// Codex ウィンドウの終了を engine が見つけ、担当 worker を起こす要求を出す。
// 通常周期の起床（work-wake.ts）とは別経路で、gh や周期に依存しない。
// 起こすのは supervisor の maybeWake の判定が通ったときだけで、入力欄に人の入力があれば見送る（消さない）。
// 成果物の意味・Phase・承認は engine が決めない。ここは「worker が読み直す契機」を作るだけ。

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Run } from "./projects.ts";

export type CodexKind = "spec" | "impl";

export interface CodexWakeTarget {
	project: string;
	repo: string;
	mainRoot: string;
	worktreeRoot: string;
	tmuxSession?: string;
}

export type CodexObservation =
	| { state: "running" }
	| { state: "exited"; code: number | null; evidence: "exit-file" | "dead-pane" }
	| { state: "missing" }
	| { state: "unknown"; reason: string };

export interface CodexRun {
	key: string;
	issue: number;
	kind: CodexKind;
	obs: CodexObservation;
}

export interface PaneRow {
	session: string;
	windowId: string;
	windowName: string;
	paneId: string;
	dead: boolean;
	owner: string;
}

const PANE_FORMAT = ["session_name", "window_id", "window_name", "pane_id", "pane_dead", "@dle_wt"]
	.map((f) => `#{${f}}`)
	.join("\t");

/** 制御文字を含む列は、列の対応が曖昧になるので判定に使わない */
function hasControl(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
}

export function parsePaneRows(stdout: string): PaneRow[] {
	const rows: PaneRow[] = [];
	for (const line of stdout.split("\n")) {
		if (!line) continue;
		const f = line.split("\t");
		if (f.length !== 6 || f.some(hasControl)) continue;
		const [session, windowId, windowName, paneId, dead, owner] = f as [string, string, string, string, string, string];
		if (dead !== "0" && dead !== "1") continue;
		rows.push({ session, windowId, windowName, paneId, dead: dead === "1", owner });
	}
	return rows;
}

/** tmux の全 pane を 1 周 1 回だけ列挙する。失敗は null（欠測） */
export async function listPanes(run: Run, signal?: AbortSignal): Promise<PaneRow[] | null> {
	const r = await run("tmux", ["list-panes", "-a", "-F", PANE_FORMAT], { timeoutMs: 5000, maxBuffer: 1 << 20, signal });
	return r.ok ? parsePaneRows(r.stdout) : null;
}

export function parseExitFile(text: string): number | null {
	const m = /^EXIT=(\d{1,3})\n$/.exec(text);
	if (!m) return null;
	const code = Number(m[1]);
	return code <= 255 ? code : null;
}

export function parseIdFile(text: string): string | null {
	const m = /^(@\d+)\n?$/.exec(text);
	return m ? (m[1] ?? null) : null;
}

/** `git worktree list --porcelain -z` から、prunable でない登録済み worktree の実パスを重複付きで返す */
export function parseWorktreeList(stdout: string): string[] {
	const paths: string[] = [];
	let current: { path: string; prunable: boolean } | null = null;
	const flush = () => {
		if (current && !current.prunable) paths.push(current.path);
		current = null;
	};
	for (const field of stdout.split("\0")) {
		if (field.startsWith("worktree ")) {
			flush();
			current = { path: field.slice("worktree ".length), prunable: false };
		} else if (field.startsWith("prunable") && current) current.prunable = true;
	}
	flush();
	return paths;
}

interface Marker {
	text: string;
	ino: number;
	mtimeMs: number;
	size: number;
}

/** 小さな通常ファイルだけを読む。symlink・大きなファイルは "bad"、無ければ "absent" */
function readMarker(file: string): Marker | "absent" | "bad" {
	try {
		const before = lstatSync(file);
		if (!before.isFile() || before.size > 64) return "bad";
		const text = readFileSync(file, "utf8");
		const after = lstatSync(file);
		if (after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.size !== before.size) return "bad";
		return { text, ino: before.ino, mtimeMs: before.mtimeMs, size: before.size };
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "bad";
	}
}

function observeRun(t: CodexWakeTarget, wt: string, issue: number, kind: CodexKind, rows: PaneRow[]): CodexRun | null {
	const name = `codex-${kind}-${issue}`;
	const dir = path.join(wt, ".harness");
	try {
		if (!lstatSync(dir).isDirectory()) return null; // .harness が symlink なら読まない
	} catch {
		return null;
	}
	const idMarker = readMarker(path.join(dir, `${name}.id`));
	// .id が無ければ実行を特定できない（速い完了で .exit が先に見えても、次の巡回で拾う）
	if (typeof idMarker === "string") return null;
	const windowId = parseIdFile(idMarker.text);
	if (!windowId) return null;
	const exitMarker = readMarker(path.join(dir, `${name}.exit`));
	// 読んだ間に .id の世代が変わっていたら今回は使わない
	const again = readMarker(path.join(dir, `${name}.id`));
	if (typeof again === "string" || again.ino !== idMarker.ino || again.mtimeMs !== idMarker.mtimeMs) return null;
	const key = createHash("sha1")
		.update(JSON.stringify([t.project, wt, issue, kind, windowId, idMarker.ino, idMarker.mtimeMs, idMarker.size]))
		.digest("hex")
		.slice(0, 12);
	const run = (obs: CodexObservation): CodexRun => ({ key, issue, kind, obs });
	const same = rows.filter((r) => r.windowId === windowId && r.windowName === name);
	if (same.some((r) => r.owner !== wt)) return run({ state: "unknown", reason: "owner" });
	if (t.tmuxSession && same.some((r) => r.session !== t.tmuxSession))
		return run({ state: "unknown", reason: "session" });
	if (same.some((r) => !r.dead)) return run({ state: "running" });
	const code = typeof exitMarker === "string" ? null : parseExitFile(exitMarker.text);
	if (exitMarker === "bad" || (typeof exitMarker !== "string" && code === null))
		return run({ state: "unknown", reason: "exit-partial" });
	if (same.length > 0) return run({ state: "exited", code, evidence: code === null ? "dead-pane" : "exit-file" });
	if (rows.some((r) => r.windowId === windowId)) return run({ state: "unknown", reason: "id-reused" });
	if (code !== null) return run({ state: "exited", code, evidence: "exit-file" });
	return run({ state: "missing" });
}

/** 対象 1 件の Codex 実行を観測する。読めなかった・曖昧なものは unknown/欠測で、null は全体が欠測 */
export async function observeTarget(
	run: Run,
	t: CodexWakeTarget,
	rows: PaneRow[] | null,
	signal?: AbortSignal,
): Promise<CodexRun[] | null> {
	if (!rows) return null;
	let root: string;
	try {
		root = realpathSync(t.worktreeRoot);
	} catch {
		return [];
	}
	const r = await run("git", ["-C", t.mainRoot, "worktree", "list", "--porcelain", "-z"], {
		timeoutMs: 5000,
		maxBuffer: 1 << 20,
		signal,
	});
	if (!r.ok) return null;
	const registered = new Map<string, number>();
	for (const p of parseWorktreeList(r.stdout)) {
		let real: string;
		try {
			real = realpathSync(p);
		} catch {
			continue;
		}
		registered.set(real, (registered.get(real) ?? 0) + 1);
	}
	const out: CodexRun[] = [];
	for (const [wt, count] of registered) {
		const m = /^issue-([1-9][0-9]*)$/.exec(path.basename(wt));
		if (count !== 1 || !m || path.dirname(wt) !== root) continue;
		for (const kind of ["spec", "impl"] as const) {
			const found = observeRun(t, wt, Number(m[1]), kind, rows);
			if (found) out.push(found);
		}
	}
	return out;
}

// --- 起床の状態機械 --------------------------------------------------------------------

/** 起床の通知先（supervisor）に渡す要求 */
export interface CodexWakeRequest {
	isCurrent: () => boolean;
	sent: (sendId?: string) => void;
	deferred: (detail: string) => void;
}

export const CODEX_WAKE_INTERVAL_MS = 30_000;
export const CODEX_INFO_AFTER_MS = 15 * 60_000;
export const CODEX_SLOW_RETRY_MS = 2 * 60_000;
/** 起こした後に tick 開始を待つ時間。1・2・3 回目の送信のあとに使う */
export const CODEX_CONFIRM_WAITS_MS = [90_000, 3 * 60_000, 6 * 60_000];
export const CODEX_MAX_SENDS = CODEX_CONFIRM_WAITS_MS.length;

type Notify = "none" | "intent" | "delivered" | "queued" | "unknown";

interface Episode {
	id: string;
	project: string;
	runs: { key: string; issue: number; kind: CodexKind }[];
	firstMono: number;
	sends: number;
	sentMono: number | null;
	hbBase: number | null;
	tickSeen: boolean;
	nextMono: number | null;
	exhausted: boolean;
	notify: Notify;
	reason: string;
}

interface MissingItem {
	project: string;
	issue: number;
	kind: CodexKind;
	firstMono: number;
	notified: boolean;
}

interface Stored {
	version: 1;
	seq: number;
	episodes: Record<
		string,
		Omit<Episode, "firstMono" | "sentMono"> & { firstWallMs: number; sentWallMs: number | null }
	>;
	missing: Record<string, Omit<MissingItem, "firstMono"> & { firstWallMs: number }>;
	unwritten: { token: string; line: string }[];
}

export interface CodexWakeDeps {
	/** 単調時計（ms） */
	now: () => number;
	/** 壁時計（ms）。再起動をまたぐ経過の復元にだけ使う */
	wall: () => number;
	stateFile: string;
	targets: () => CodexWakeTarget[];
	panes: () => Promise<PaneRow[] | null>;
	observe: (t: CodexWakeTarget, rows: PaneRow[] | null) => Promise<CodexRun[] | null>;
	requestWake: (project: string, request: CodexWakeRequest) => void;
	cancelWake: (project: string) => void;
	wakeTarget: (project: string) => Promise<void>;
	/** loop-heartbeat の last_tick_at（ms）。読めなければ null */
	heartbeat: (t: CodexWakeTarget) => number | null;
	journal: (line: string) => void;
	journalHas: (token: string) => boolean;
	inform: (project: string, text: string, issue: string) => "sent" | "queued" | "held";
	log: (m: string) => void;
}

export class CodexWakeMonitor {
	private d: CodexWakeDeps;
	private episodes = new Map<string, Episode>();
	private missing = new Map<string, MissingItem>();
	private deadSeen = new Set<string>();
	private seq = 0;
	private unwritten: { token: string; line: string }[] = [];
	private running = false;
	private stopped = false;

	constructor(d: CodexWakeDeps) {
		this.d = d;
		this.load();
	}

	stop() {
		this.stopped = true;
		for (const e of this.episodes.values()) this.d.cancelWake(e.project);
	}

	// --- 永続化 ---
	private load() {
		const { stateFile } = this.d;
		if (!existsSync(stateFile)) return;
		try {
			const s = JSON.parse(readFileSync(stateFile, "utf8")) as Stored;
			if (s.version !== 1) throw new Error(`未知の版 ${String(s.version)}`);
			const now = this.d.now();
			const wall = this.d.wall();
			const mono = (w: number) => now - Math.max(0, wall - w);
			this.seq = s.seq;
			this.unwritten = s.unwritten ?? [];
			for (const [project, e] of Object.entries(s.episodes ?? {})) {
				const { firstWallMs, sentWallMs, ...rest } = e;
				// 通知の意図だけが残っていれば、配送結果は不明
				this.episodes.set(project, {
					...rest,
					notify: rest.notify === "intent" ? "unknown" : rest.notify,
					firstMono: mono(firstWallMs),
					sentMono: sentWallMs === null ? null : mono(sentWallMs),
				});
			}
			for (const [key, m] of Object.entries(s.missing ?? {})) {
				const { firstWallMs, ...rest } = m;
				this.missing.set(key, { ...rest, firstMono: mono(firstWallMs) });
			}
		} catch (e) {
			// 原本は残す（破損・未知版を上書きして失わない）
			try {
				renameSync(stateFile, `${stateFile}.broken-${this.d.wall()}`);
			} catch {}
			this.d.log(`codex-wake: 状態ファイルを読めないため退避して初期化しました: ${(e as Error).message}`);
		}
	}

	private save() {
		const now = this.d.now();
		const wall = this.d.wall();
		const w = (mono: number) => wall - Math.max(0, now - mono);
		const s: Stored = { version: 1, seq: this.seq, episodes: {}, missing: {}, unwritten: this.unwritten };
		for (const [project, e] of this.episodes) {
			const { firstMono, sentMono, ...rest } = e;
			s.episodes[project] = { ...rest, firstWallMs: w(firstMono), sentWallMs: sentMono === null ? null : w(sentMono) };
		}
		for (const [key, m] of this.missing) {
			const { firstMono, ...rest } = m;
			s.missing[key] = { ...rest, firstWallMs: w(firstMono) };
		}
		try {
			mkdirSync(path.dirname(this.d.stateFile), { recursive: true });
			const tmp = `${this.d.stateFile}.tmp-${process.pid}`;
			writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
			renameSync(tmp, this.d.stateFile);
		} catch (e) {
			this.d.log(`codex-wake: 状態を保存できません: ${(e as Error).message}`);
		}
	}

	// --- journal（試行 ID で重複させない） ---
	private flushJournal() {
		const rest: typeof this.unwritten = [];
		for (const u of this.unwritten) {
			try {
				if (!this.d.journalHas(u.token)) this.d.journal(u.line);
			} catch {
				rest.push(u);
			}
		}
		this.unwritten = rest;
	}

	private record(ep: Episode, attempt: string, result: string) {
		for (const r of ep.runs)
			this.unwritten.push({
				// 行の実部分文字列。末尾の空白で attempt=e-1 が e-10 に誤一致しない
				token: `run=${r.key} attempt=${attempt} `,
				line: `[${ep.project}] #${r.issue} codex ${r.kind} run=${r.key} attempt=${attempt} ${result}`,
			});
		this.save();
		this.flushJournal();
	}

	private nextAttempt(ep: Episode): string {
		return `${ep.id}-${++this.seq}`;
	}

	// --- 巡回 ---
	async tick() {
		if (this.running || this.stopped) return;
		this.running = true;
		try {
			await this.tickOnce();
		} finally {
			this.running = false;
		}
	}

	private async tickOnce() {
		this.flushJournal();
		const targets = this.d.targets();
		for (const project of [...this.episodes.keys()]) {
			if (targets.some((t) => t.project === project)) continue;
			this.d.cancelWake(project);
			this.episodes.delete(project);
		}
		for (const [key, m] of [...this.missing])
			if (!targets.some((t) => t.project === m.project)) this.missing.delete(key);
		if (targets.length) {
			const rows = await this.d.panes();
			for (const t of targets) {
				if (this.stopped) break;
				try {
					await this.project(t, rows);
				} catch (e) {
					this.d.log(`codex-wake: ${t.project} の巡回に失敗しました: ${(e as Error).message}`);
				}
			}
		}
		this.save();
	}

	private async project(t: CodexWakeTarget, rows: PaneRow[] | null) {
		const runs = await this.d.observe(t, rows);
		if (!runs) return; // 欠測。既にある pending の証拠は消さない
		const now = this.d.now();
		const exited: CodexRun[] = [];
		for (const r of runs) {
			if (r.obs.state !== "exited") continue;
			// 終了値の無い dead pane は、次の巡回でも dead のままなら確定する
			if (r.obs.code === null && !this.deadSeen.has(r.key)) {
				this.deadSeen.add(r.key);
				continue;
			}
			exited.push(r);
		}
		const keys = new Set(runs.map((r) => r.key));
		let ep = this.episodes.get(t.project);
		if (ep) {
			ep.runs = ep.runs.filter((r) => keys.has(r.key));
			if (!ep.runs.length) {
				this.d.cancelWake(t.project);
				this.episodes.delete(t.project);
				ep = undefined;
			}
		}
		const fresh = exited.filter((r) => !ep?.runs.some((x) => x.key === r.key));
		if (fresh.length) {
			const all = [...(ep?.runs ?? []), ...fresh.map(({ key, issue, kind }) => ({ key, issue, kind }))];
			const id = createHash("sha1")
				.update(
					all
						.map((r) => r.key)
						.sort()
						.join(","),
				)
				.digest("hex")
				.slice(0, 8);
			// 実行キーが増えたら別エピソード（送信回数・通知状態を戻す）
			if (ep) this.d.cancelWake(t.project);
			ep = {
				id,
				project: t.project,
				runs: all,
				// 実行キー集合が変わったら経過も始め直す（旧エピソードの経過で info が早く出ない）
				firstMono: now,
				sends: 0,
				sentMono: null,
				hbBase: null,
				tickSeen: false,
				nextMono: now,
				exhausted: false,
				notify: "none",
				reason: "",
			};
			this.episodes.set(t.project, ep);
		}
		for (const [key, m] of [...this.missing])
			if (m.project === t.project && !runs.some((r) => r.key === key && r.obs.state === "missing"))
				this.missing.delete(key);
		for (const r of runs) {
			if (r.obs.state !== "missing") continue;
			const m = this.missing.get(r.key) ?? {
				project: t.project,
				issue: r.issue,
				kind: r.kind,
				firstMono: now,
				notified: false,
			};
			this.missing.set(r.key, m);
			if (!m.notified && now - m.firstMono >= CODEX_INFO_AFTER_MS) {
				m.notified = true;
				const min = Math.floor((now - m.firstMono) / 60_000);
				this.d.inform(
					t.project,
					`[${t.project}] #${m.issue} の Codex(${m.kind}) の窓が消えていて、終了値もありません（窓消失・終了値なし。経過 ${min} 分）。worker は起こしていません。人が状態を確認してください。`,
					String(m.issue),
				);
				this.d.journal(`[${t.project}] #${m.issue} codex ${m.kind} run=${r.key} 窓消失・終了値なし（info 済み）`);
			}
		}
		if (ep) await this.drive(ep, t);
	}

	private async drive(ep: Episode, t: CodexWakeTarget) {
		const now = this.d.now();
		if ((ep.sentMono !== null || ep.hbBase !== null) && !ep.tickSeen) {
			const hb = this.d.heartbeat(t);
			if (hb !== null && hb > (ep.hbBase ?? 0)) {
				ep.tickSeen = true;
				ep.nextMono = null;
				// 取り込み成功ではない。worker が tick を始めたことだけを表す
				this.record(ep, this.nextAttempt(ep), "tick-started");
			}
		}
		if (!ep.tickSeen && ep.sentMono !== null) {
			const wait = CODEX_CONFIRM_WAITS_MS[Math.min(ep.sends, CODEX_MAX_SENDS) - 1] ?? 0;
			if (now - ep.sentMono >= wait) {
				ep.sentMono = null;
				this.record(ep, this.nextAttempt(ep), "resume-unconfirmed");
				if (ep.sends >= CODEX_MAX_SENDS) {
					ep.exhausted = true;
					ep.nextMono = null;
					this.record(ep, this.nextAttempt(ep), "確認不能（再送の上限に達したため止めます）");
					this.notifyOnce(ep, "unconfirmed");
				} else ep.nextMono = now;
			}
		}
		if (ep.notify === "none" && now - ep.firstMono >= CODEX_INFO_AFTER_MS) this.notifyOnce(ep, "stalled");
		if (ep.tickSeen || ep.exhausted || ep.sentMono !== null) return;
		if (ep.nextMono !== null && now >= ep.nextMono) await this.attempt(ep, t);
	}

	private async attempt(ep: Episode, t: CodexWakeTarget) {
		const now = this.d.now();
		const baseline = this.d.heartbeat(t);
		let seen = false;
		ep.nextMono = now + (now - ep.firstMono >= CODEX_INFO_AFTER_MS ? CODEX_SLOW_RETRY_MS : CODEX_WAKE_INTERVAL_MS);
		const alive = () => !this.stopped && this.episodes.get(ep.project) === ep;
		const onSent = (sendId?: string) => {
			if (!alive() || ep.sentMono !== null) return;
			seen = true;
			ep.sends += 1;
			ep.sentMono = this.d.now();
			ep.hbBase = baseline;
			ep.nextMono = null;
			ep.reason = "sent";
			this.record(ep, this.nextAttempt(ep), `sent${sendId ? ` send=${sendId}` : ""}`);
		};
		const onDeferred = (detail: string) => {
			// 他の送信が走っていただけの再走査は試行に数えない
			if (!alive() || seen || detail === "in-flight") {
				if (detail === "in-flight") seen = true;
				return;
			}
			seen = true;
			ep.reason = detail;
			this.record(ep, this.nextAttempt(ep), `${detail === "send-error" ? "failed" : "deferred"} ${detail}`);
		};
		this.d.requestWake(ep.project, {
			isCurrent: () => alive() && ep.sentMono === null && !ep.exhausted && !ep.tickSeen,
			sent: onSent,
			deferred: onDeferred,
		});
		try {
			await this.d.wakeTarget(ep.project);
		} catch {
			onDeferred("send-error");
		}
		if (!seen) onDeferred("unknown");
		// 要求を残すと、この巡回の予定とは別の tick で送られてしまう
		this.d.cancelWake(ep.project);
	}

	private notifyOnce(ep: Episode, kind: "stalled" | "unconfirmed") {
		if (ep.notify !== "none") return;
		const now = this.d.now();
		const min = Math.floor((now - ep.firstMono) / 60_000);
		const issues = [...new Set(ep.runs.map((r) => `#${r.issue}`))].join(",");
		const kinds = [...new Set(ep.runs.map((r) => r.kind))].join("/");
		const text =
			kind === "unconfirmed"
				? `[${ep.project}] Codex(${kinds}) の終了後に worker へ起こしの入力を ${ep.sends} 回送りましたが、tick の開始を確認できませんでした（確認不能。${issues}、経過 ${min} 分）。以後は通常周期に任せます。`
				: ep.tickSeen
					? `[${ep.project}] Codex(${kinds}) の終了後、worker の tick は始まりましたが、まだ取り込みを確認できません（${issues}、経過 ${min} 分）。人が状態を確認してください。`
					: `[${ep.project}] Codex(${kinds}) の終了後、worker を起こせていません（${issues}、経過 ${min} 分、直近の理由: ${ep.reason || "未判定"}）。入力欄に文字が残っているなどの可能性があります。人の入力は消していません。`;
		ep.notify = "intent";
		this.save();
		try {
			const how = this.d.inform(ep.project, text, String(ep.runs[0]?.issue ?? ""));
			ep.notify = how === "sent" ? "delivered" : "queued";
		} catch {
			ep.notify = "unknown";
			this.d.journal(`[${ep.project}] ${issues} codex info の送達不明（再送しません）`);
		}
	}

	/** テスト用: 保留中のエピソードの要約 */
	snapshot() {
		return [...this.episodes.values()].map((e) => ({
			project: e.project,
			keys: e.runs.map((r) => r.key),
			sends: e.sends,
			notify: e.notify,
			exhausted: e.exhausted,
			tickSeen: e.tickSeen,
		}));
	}
}

/** loop-heartbeat の last_tick_at を ms で返す。形式が違う・読めないときは null */
export function readHeartbeat(mainRoot: string): number | null {
	try {
		const file = path.join(mainRoot, ".harness", "loop-heartbeat");
		if (!lstatSync(file).isFile()) return null;
		const m = /^last_tick_at=(\S+)$/m.exec(readFileSync(file, "utf8"));
		const ms = m ? Date.parse(m[1] ?? "") : Number.NaN;
		return Number.isFinite(ms) ? ms : null;
	} catch {
		return null;
	}
}
