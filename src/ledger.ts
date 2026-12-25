// タスク台帳。engine だけが書く（窓口・worker・CLI は engine に頼んで書く）ので、同時書き込みで壊れない。
// 人が開いて読めるよう、タスクは1件1ファイルの Markdown（先頭に key: value）、記録は JSONL にしている。
//
// <home>/
//   projects.json           登録したリポジトリ
//   state.json              採番・ボードのメッセージ ID・振り返りの進み具合
//   tasks/T-0001.md         1タスク1ファイル
//   attention.json / .md    あなた待ち（A-番号）
//   outbox/<project>.jsonl  worker がいない間に届いた指示（起動したら渡す）
//   board.md                ボードの元
//   journal/YYYY-MM-DD.md   起きたことの時系列
//   learnings/failures.jsonl / rules.md   自己改善

import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type { WorkerPermissionMode } from "./config.ts";
import { isObject, parseStrictJson } from "./harness-json.ts";
import type { ReadFailure, WakeLocal } from "./work-wake.ts";

export type TaskStatus = "inbox" | "queued" | "ai-working" | "waiting-human" | "blocked" | "done";
export const TASK_STATUSES: TaskStatus[] = ["inbox", "queued", "ai-working", "waiting-human", "blocked", "done"];

export interface Task {
	id: string;
	project: string;
	issue: string;
	pr: string;
	title: string;
	status: TaskStatus;
	phase: string;
	waiting: string;
	created: string;
	updated: string;
	next: string;
	history: string[];
	postMerge?: "pending" | "confirmed";
	releaseTag?: string;
	handoffTo?: string;
	blockedAt?: string;
	blockedBy?: string;
}

export type AttentionKind = "interview" | "merge" | "blocked" | "setup" | "permission" | "session";

export interface Attention {
	id: string;
	taskId: string;
	project: string;
	issue: string;
	pr: string;
	kind: AttentionKind;
	title: string;
	url: string;
	summary: string;
	status: "open" | "resolved";
	createdAt: string;
	resolvedAt?: string;
	handedAt?: string;
	answer?: string;
	messageId?: string;
	/** 分割投稿の全メッセージの ID（送信順）。リアクションの逆引き用。無い古い項目は messageId だけで引く */
	messageIds?: string[];
}

export interface AddedAttention {
	attention: Attention;
	resolved: Attention[];
}

/**
 * harness: discord-loop-engine の issue-loop で進める（設定はリポジトリか engine 側の harness.json）
 * native:  リポジトリ独自のループ（oogiri-doc の /parallel-cycle-loop など）で進める。全 worker 共通の停止ガードは適用する
 */
export type LoopMode = "harness" | "native";

export interface Project {
	name: string;
	repo: string;
	path: string;
	active: boolean;
	addedAt: string;
	mode: LoopMode;
	/** native のとき worker に最初に入力するコマンド（例: /parallel-cycle-loop） */
	initialPrompt?: string;
	/** native のとき、そのリポジトリのスクリプトが前提にしている tmux セッション名（例: dev） */
	tmuxSession?: string;
	/** worker を起動するときに追加で許可するもの（--allowedTools の形式） */
	allow?: string[];
	/** worker の permission mode の上書き。未指定は config の worker.permissionMode、null はフラグを渡さない */
	permissionMode?: WorkerPermissionMode | null;
	/**
	 * 独自のループがあっても harness で進めると人が決めているとき（dle add --harness / dle mode harness）。
	 * 調査では native を提案せず、独自のループから固有の手順を hooks に写す。設定が確定したら消す
	 */
	harnessOnly?: boolean;
}

export interface ProfileDraft {
	mode: LoopMode;
	profile?: Record<string, unknown>;
	initialPrompt?: string;
	tmuxSession?: string;
	summary: string;
	attention?: string;
	proposedAt: string;
}

export interface Learning {
	ts: string;
	project: string;
	issue: string;
	tag: string;
	summary: string;
	detail: string;
	promoted: boolean;
}

/** harness-phase の通知ごとに記録する、プロジェクト・Issue 別の前回の遷移先（強制整理の境界の識別に使う） */
export interface PhaseRefreshSeen {
	/** done も名前のまま保存する */
	phase: string;
	sequence: number;
	/** transition_id の無い通知（手動・旧版）で更新したときは省く */
	transitionId?: string;
}

interface State {
	taskSeq: number;
	attentionSeq: number;
	boardMessageId: string | null;
	boardChannelId: string | null;
	doneSinceRetro: number;
	lastRetroAt: string;
	retroRequestedAt: string | null;
	/** プロジェクトごとに、通知済み（または起動時に既にあった）CI の run ID */
	ciSeen: Record<string, number[]>;
	defaultBranches: Record<string, string>;
	/** プロジェクトごとの、前回 queueTick で見えた harness:queued の Issue 番号（任意項目。無ければ初回） */
	queuedSeen?: Record<string, string[]>;
	/** プロジェクト → Issue 番号 → 前回の遷移（任意項目。旧 state.json には無い） */
	phaseRefreshSeen?: Record<string, Record<string, PhaseRefreshSeen>>;
}

/** 一覧の絞り込み条件。attention_list・ボード・Web ダッシュボードが同じ条件を使い、食い違わないようにする */
export const isOpenAttention = (a: Attention) => a.status === "open";
export const isWorkingTask = (t: Task) => t.status === "ai-working" || t.status === "blocked";
export const isQueuedTask = (t: Task) => t.status === "queued" || t.status === "inbox";

export const KIND_LABEL: Record<AttentionKind, string> = {
	interview: "要件確認",
	merge: "マージ承認",
	blocked: "要対応",
	setup: "設定の確認",
	permission: "許可の確認",
	session: "セッションの確認",
};

function writeAtomic(file: string, content: string, mode = 0o666) {
	mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${randomUUID()}`;
	const fd = openSync(tmp, "wx", mode);
	let renamed = false;
	try {
		try {
			writeFileSync(fd, content);
		} finally {
			closeSync(fd);
		}
		// 途中で落ちても、元のファイルか新しいファイルのどちらかが必ず残る
		renameSync(tmp, file);
		renamed = true;
	} finally {
		if (!renamed) unlinkSync(tmp);
	}
}

export function validTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function validTag(value: string) {
	return (
		value.length > 0 &&
		value === value.trim() &&
		value.length <= 255 &&
		!/\p{Cc}|\p{Surrogate}|[\u2028\u2029]/u.test(value)
	);
}

const extraKeys = ["postMerge", "releaseTag", "handoffTo", "blockedAt", "blockedBy"] as const;
function validExtra(t: Partial<Task>) {
	return (
		(!t.postMerge || ["pending", "confirmed"].includes(t.postMerge)) &&
		(!t.releaseTag || validTag(t.releaseTag)) &&
		(!t.handoffTo || /^T-0*[1-9]\d*$/.test(t.handoffTo)) &&
		(!t.blockedAt || validTimestamp(t.blockedAt)) &&
		(!t.blockedBy || /^(?:A-|pr:)[1-9]\d*$/.test(t.blockedBy))
	);
}

export interface NoticeRecord {
	key: string;
	stage: "claimed" | "accepted";
	at: string;
}
export type MergeScope = Pick<Attention, "project" | "taskId" | "issue" | "pr"> & { repo: string; attentionId: string };

function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

class WakeLedgerFormat extends Error {}

function wakeReadText(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function wakeJson(text: string): unknown {
	try {
		return parseStrictJson(text);
	} catch {
		throw new WakeLedgerFormat();
	}
}

export function wakeLedgerFailure(source: ReadFailure["source"], error: unknown): ReadFailure {
	return { source, code: error instanceof WakeLedgerFormat ? "invalid" : "unavailable" };
}

function isWakeLink(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && /^(?:0|[1-9][0-9]*)?$/.test(value));
}

function wakeLink(value: string | undefined): string {
	// 旧データの 0 は未リンク。台帳に保存された値まで変えると既存の読み取りに影響する。
	return value === "0" ? "" : (value ?? "");
}

function wakeAttention(raw: unknown): raw is Attention {
	if (!isObject(raw)) return false;
	return (
		typeof raw.id === "string" &&
		/^A-[0-9]+$/.test(raw.id) &&
		BigInt(raw.id.slice(2)) > 0n &&
		typeof raw.project === "string" &&
		raw.project.length > 0 &&
		typeof raw.kind === "string" &&
		Object.hasOwn(KIND_LABEL, raw.kind) &&
		(raw.status === "open" || raw.status === "resolved") &&
		["issue", "pr", "taskId", "summary", "createdAt"].every((key) => typeof raw[key] === "string") &&
		[raw.issue, raw.pr].every(isWakeLink) &&
		(raw.answer === undefined || typeof raw.answer === "string") &&
		(raw.resolvedAt === undefined || typeof raw.resolvedAt === "string")
	);
}

export type DispatchClose = "info" | "engine" | "merge" | "concierge";
/** 完了の投稿の予約と結果。1 依頼につき 1 つ（late = merge／concierge で閉じた後の worker の info） */
export interface DispatchPost {
	by: "info" | "engine" | "late";
	state: "claimed" | "sent" | "failed" | "unknown";
	/** 戻し・確定のときに自分の予約かを確かめる */
	token: string;
	claimedAt: string;
	sentAt?: string;
}
/** 窓口の依頼（dispatch）の記録。dispatches.json に持つ */
export interface Dispatch {
	id: string;
	project: string;
	taskId: string;
	text: string;
	createdAt: string;
	status: "open" | "closed";
	closedAt?: string;
	closedBy?: DispatchClose;
	/** 紐づくタスクが done に「変わった」時刻。dispatch 時に既に done のタスクでは付けない */
	ledgerDoneAt?: string;
	doneNote?: string;
	/** PR ありで done になり、マージ完了の sent を待っている PR 番号 */
	mergePr?: string;
	post?: DispatchPost;
}
export interface DispatchFile {
	version: 1;
	seq: number;
	items: Dispatch[];
	/** 最後に窓口へ送った滞留一覧（再起動しても二重に送らないため） */
	overdue?: { ids: string[]; sentAt: string };
}
const DISPATCH_PRUNE_MS = 7 * 86_400_000;

function checkDispatchFile(raw: unknown): DispatchFile {
	const bad = () => new Error("dispatches.json の形が不正です");
	if (!isObject(raw) || raw.version !== 1 || !Number.isSafeInteger(raw.seq) || !Array.isArray(raw.items)) throw bad();
	const str = (v: unknown) => typeof v === "string";
	const opt = (v: unknown) => v === undefined || typeof v === "string";
	for (const d of raw.items as unknown[]) {
		if (
			!isObject(d) ||
			!str(d.id) ||
			!str(d.project) ||
			!str(d.taskId) ||
			!str(d.text) ||
			!str(d.createdAt) ||
			(d.status !== "open" && d.status !== "closed") ||
			!opt(d.closedAt) ||
			!(d.closedBy === undefined || ["info", "engine", "merge", "concierge"].includes(d.closedBy as string)) ||
			!opt(d.ledgerDoneAt) ||
			!opt(d.doneNote) ||
			!opt(d.mergePr)
		)
			throw bad();
		if (d.post !== undefined) {
			const p = d.post;
			if (
				!isObject(p) ||
				!["info", "engine", "late"].includes(p.by as string) ||
				!["claimed", "sent", "failed", "unknown"].includes(p.state as string) ||
				!str(p.token) ||
				!str(p.claimedAt) ||
				!opt(p.sentAt)
			)
				throw bad();
		}
	}
	if (raw.overdue !== undefined) {
		const o = raw.overdue;
		if (!isObject(o) || !Array.isArray(o.ids) || !o.ids.every((x) => typeof x === "string") || !str(o.sentAt))
			throw bad();
	}
	return raw as unknown as DispatchFile;
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");

export class Ledger {
	readonly dir: string;
	readonly now: () => Date;

	constructor(dir: string, now: () => Date = () => new Date()) {
		this.dir = dir;
		this.now = now;
		for (const d of ["tasks", "journal", "learnings", "outbox"]) mkdirSync(path.join(dir, d), { recursive: true });
	}

	private iso() {
		return this.now().toISOString();
	}

	private stamp() {
		const d = this.now();
		return `${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)} ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}`;
	}

	// --- state -------------------------------------------------------------------
	state(): State {
		return {
			taskSeq: 0,
			attentionSeq: 0,
			boardMessageId: null,
			boardChannelId: null,
			doneSinceRetro: 0,
			lastRetroAt: this.iso(),
			retroRequestedAt: null,
			ciSeen: {},
			defaultBranches: {},
			...readJson<Partial<State>>(path.join(this.dir, "state.json"), {}),
		};
	}

	/**
	 * phaseRefreshSeen を厳格に読む。state() は壊れた JSON を空として隠すため、保存前の判定には使わない
	 * （壊れたファイルを初回とみなして上書きしない）。ファイルが無いのは初回として空を返す。壊れていれば投げる。
	 */
	strictPhaseSeen(): Record<string, Record<string, PhaseRefreshSeen>> {
		const file = path.join(this.dir, "state.json");
		if (!existsSync(file)) return {};
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("state.json の形が不正です");
		const seen = (raw as { phaseRefreshSeen?: unknown }).phaseRefreshSeen;
		if (seen === undefined) return {};
		if (typeof seen !== "object" || seen === null || Array.isArray(seen))
			throw new Error("phaseRefreshSeen が不正です");
		for (const issues of Object.values(seen)) {
			if (typeof issues !== "object" || issues === null || Array.isArray(issues))
				throw new Error("phaseRefreshSeen が不正です");
			for (const v of Object.values(issues as Record<string, unknown>)) {
				const e = v as Partial<PhaseRefreshSeen> | null;
				if (
					typeof e !== "object" ||
					e === null ||
					typeof e.phase !== "string" ||
					!Number.isSafeInteger(e.sequence) ||
					(e.transitionId !== undefined && typeof e.transitionId !== "string")
				)
					throw new Error("phaseRefreshSeen が不正です");
			}
		}
		return seen as Record<string, Record<string, PhaseRefreshSeen>>;
	}

	/**
	 * dispatches.json を厳格に読む。壊れていれば投げる（空とみなして上書きしない）。ファイルが無ければ空。
	 */
	strictDispatches(): DispatchFile {
		const file = path.join(this.dir, "dispatches.json");
		if (!existsSync(file)) return { version: 1, seq: 0, items: [] };
		return checkDispatchFile(JSON.parse(readFileSync(file, "utf8")));
	}

	/** 保存のたびに、閉じて 7 日を過ぎた記録（投稿中のものを除く）を消す */
	saveDispatches(f: DispatchFile) {
		const nowMs = this.now().getTime();
		const items = f.items.filter(
			(d) =>
				!(
					d.status === "closed" &&
					d.post?.state !== "claimed" &&
					d.closedAt &&
					nowMs - Date.parse(d.closedAt) > DISPATCH_PRUNE_MS
				),
		);
		writeAtomic(path.join(this.dir, "dispatches.json"), `${JSON.stringify({ ...f, items }, null, 2)}\n`, 0o600);
	}

	/** 依頼を記録して D-番号を採番する（読み→採番→保存は同期） */
	addDispatch(input: { project: string; taskId: string; text: string; createdAt: string }): Dispatch {
		const f = this.strictDispatches();
		f.seq += 1;
		const d: Dispatch = {
			id: `D-${f.seq}`,
			project: input.project,
			taskId: input.taskId,
			text: input.text.slice(0, 200),
			createdAt: input.createdAt,
			status: "open",
		};
		f.items.push(d);
		this.saveDispatches(f);
		return d;
	}

	saveState(patch: Partial<State>) {
		writeAtomic(path.join(this.dir, "state.json"), `${JSON.stringify({ ...this.state(), ...patch }, null, 2)}\n`);
	}

	wakeQueued(project: string, numbers: string[] | null): string[] {
		const file = path.join(this.dir, "state.json");
		const state = wakeJson(wakeReadText(file) ?? "{}");
		if (!isObject(state)) throw new WakeLedgerFormat();
		for (const key of ["taskSeq", "attentionSeq", "doneSinceRetro"]) {
			const n = state[key];
			if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) throw new WakeLedgerFormat();
		}
		const seen = state.queuedSeen ?? {};
		if (
			!isObject(seen) ||
			Object.values(seen).some(
				(list) =>
					list !== null &&
					(!Array.isArray(list) ||
						list.some((n) => typeof n !== "string" || !/^[1-9][0-9]*$/.test(n)) ||
						new Set(list).size !== list.length),
			)
		)
			throw new WakeLedgerFormat();
		const previous = Object.hasOwn(seen, project) ? (seen[project] as string[] | null) : undefined;
		if (numbers && (!previous || previous.length !== numbers.length || numbers.some((n) => !previous.includes(n))))
			writeAtomic(file, `${JSON.stringify({ ...state, queuedSeen: { ...seen, [project]: numbers } }, null, 2)}\n`);
		return previous && numbers ? numbers.filter((n) => !previous.includes(n)) : [];
	}

	// --- projects ----------------------------------------------------------------
	projects(): Project[] {
		// mode が無いのは 0.1.0 の形式。その頃はすべて harness だった
		return readJson<Project[]>(path.join(this.dir, "projects.json"), []).map((p) => ({
			...p,
			mode: p.mode ?? "harness",
		}));
	}

	wakeProjects(): Project[] {
		const raw = wakeJson(wakeReadText(path.join(this.dir, "projects.json")) ?? "[]");
		if (!Array.isArray(raw)) throw new WakeLedgerFormat();
		const names = new Set<string>();
		return raw.map((p: unknown): Project => {
			if (
				!isObject(p) ||
				typeof p.name !== "string" ||
				!/^[\w.-]+$/.test(p.name) ||
				names.has(p.name) ||
				typeof p.path !== "string" ||
				!p.path ||
				typeof p.active !== "boolean" ||
				(p.mode !== undefined && p.mode !== null && p.mode !== "harness" && p.mode !== "native")
			)
				throw new WakeLedgerFormat();
			names.add(p.name);
			return { ...p, mode: p.mode ?? "harness", repo: typeof p.repo === "string" ? p.repo : "" } as Project;
		});
	}

	// --- プロジェクトの設定（engine 側の harness.json） ----------------------------------
	profilePath(name: string): string {
		return path.join(this.dir, "projects", name, "harness.json");
	}

	/** 実際に使われる harness.json（リポジトリにあればそちらを優先）。無ければ null */
	effectiveProfilePath(p: Project): string | null {
		const inRepo = path.join(p.path, ".claude", "harness.json");
		if (existsSync(inRepo)) return inRepo;
		const own = this.profilePath(p.name);
		return existsSync(own) ? own : null;
	}

	profile(p: Project): Record<string, unknown> | null {
		const f = this.effectiveProfilePath(p);
		return f ? readJson<Record<string, unknown> | null>(f, null) : null;
	}

	/** 調査が終わって使える状態か（native は設定ファイル不要） */
	isReady(p: Project): boolean {
		return p.mode === "native" || this.effectiveProfilePath(p) !== null;
	}

	saveDraft(name: string, draft: ProfileDraft) {
		writeAtomic(path.join(this.dir, "projects", name, "draft.json"), `${JSON.stringify(draft, null, 2)}\n`);
	}

	draft(name: string): ProfileDraft | null {
		return readJson<ProfileDraft | null>(path.join(this.dir, "projects", name, "draft.json"), null);
	}

	/** 確認済みの案を本番の設定にする */
	activateDraft(name: string): Project {
		const d = this.draft(name);
		const p = this.projects().find((x) => x.name === name);
		if (!d || !p) throw new Error(`${name} の設定案がありません`);
		if (d.mode === "harness") {
			if (!d.profile) throw new Error("harness モードの案に profile がありません");
			writeAtomic(
				this.profilePath(name),
				`${JSON.stringify({ project: name, repo: p.repo, ...d.profile }, null, "\t")}\n`,
			);
		}
		const next = this.upsertProject({
			...p,
			mode: d.mode,
			initialPrompt: d.mode === "native" ? d.initialPrompt : undefined,
			tmuxSession: d.mode === "native" ? d.tmuxSession : undefined,
			harnessOnly: undefined,
		});
		writeAtomic(path.join(this.dir, "projects", name, "draft.json"), "null\n");
		this.journal(`[${name}] 設定を確定（${d.mode}）`);
		return next;
	}

	upsertProject(p: Omit<Project, "addedAt"> & { addedAt?: string }): Project {
		const list = this.projects().filter((x) => x.name !== p.name);
		const prev = this.projects().find((x) => x.name === p.name);
		const next: Project = { ...p, addedAt: prev?.addedAt ?? p.addedAt ?? this.iso() };
		list.push(next);
		writeAtomic(path.join(this.dir, "projects.json"), `${JSON.stringify(list, null, 2)}\n`);
		return next;
	}

	// --- tasks -------------------------------------------------------------------
	private taskFile(id: string) {
		return path.join(this.dir, "tasks", `${id}.md`);
	}

	static renderTask(t: Task): string {
		const head = ["id", "project", "issue", "pr", "title", "status", "phase", "waiting", "created", "updated"] as const;
		const fm = [...head, ...extraKeys.filter((k) => t[k])]
			.map((k) => `${k}: ${String(t[k] ?? "").replace(/\n/g, " ")}`)
			.join("\n");
		return `---\n${fm}\n---\n## 次にやること\n${t.next || "-"}\n\n## 経緯\n${t.history.map((h) => `- ${h}`).join("\n")}\n`;
	}

	static parseTask(text: string, strict = false): Task | null {
		const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
		if (!m) return null;
		const fields: Record<string, string> = Object.create(null);
		for (const line of (m[1] as string).split("\n")) {
			const i = line.indexOf(":");
			if (strict && i <= 0) return null;
			if (i > 0) {
				const key = line.slice(0, i).trim();
				if (strict && Object.hasOwn(fields, key)) return null;
				fields[key] = line.slice(i + 1).trim();
			}
		}
		if (
			strict &&
			(!fields.project ||
				!fields.id ||
				!TASK_STATUSES.some((v) => v === fields.status) ||
				![fields.issue, fields.pr].every(isWakeLink))
		)
			return null;
		const extra = Object.fromEntries(extraKeys.filter((k) => fields[k]).map((k) => [k, fields[k]])) as Partial<Task>;
		if (strict && !validExtra(extra)) return null;
		const body = m[2] as string;
		const next = /## 次にやること\n([\s\S]*?)\n\n## 経緯/.exec(body)?.[1]?.trim() ?? "";
		const history = (/## 経緯\n([\s\S]*)$/.exec(body)?.[1] ?? "")
			.split("\n")
			.filter((l) => l.startsWith("- "))
			.map((l) => l.slice(2));
		return {
			...extra,
			id: fields.id ?? "",
			project: fields.project ?? "",
			issue: fields.issue ?? "",
			pr: fields.pr ?? "",
			title: fields.title ?? "",
			status: (TASK_STATUSES as string[]).includes(fields.status ?? "") ? (fields.status as TaskStatus) : "inbox",
			phase: fields.phase ?? "",
			waiting: fields.waiting ?? "",
			created: fields.created ?? "",
			updated: fields.updated ?? "",
			next: next === "-" ? "" : next,
			history,
		};
	}

	// 通常表示の欠損時の代替値を、修正や解消の根拠にしない。
	strictTask(id: string) {
		if (!/^T-0*[1-9]\d*$/.test(id)) throw new WakeLedgerFormat();
		const file = this.taskFile(id);
		if (!lstatSync(file).isFile()) throw new WakeLedgerFormat();
		const text = readFileSync(file, "utf8");
		const task = Ledger.parseTask(text, true);
		if (
			!task ||
			task.id !== id ||
			!/^---\n[\s\S]*?\n---\n## 次にやること\n[\s\S]*?\n\n## 経緯\n/.test(text) ||
			!validTimestamp(task.created) ||
			!validTimestamp(task.updated) ||
			text.includes("\r")
		)
			throw new WakeLedgerFormat();
		return { task, text };
	}

	taskSnapshot() {
		const rows = new Map<string, ReturnType<Ledger["strictTask"]>>();
		let incomplete = false;
		for (const file of readdirSync(path.join(this.dir, "tasks"))
			.filter((f) => /^T-.*\.md$/.test(f))
			.sort()) {
			const id = file.slice(0, -3);
			try {
				rows.set(id, this.strictTask(id));
			} catch {
				incomplete = true;
			}
		}
		return { rows, incomplete };
	}

	tasks(): Task[] {
		const dir = path.join(this.dir, "tasks");
		return readdirSync(dir)
			.filter((f) => /^T-\d+\.md$/.test(f))
			.sort()
			.map((f) => Ledger.parseTask(readFileSync(path.join(dir, f), "utf8")))
			.filter((t): t is Task => t !== null);
	}

	wakeLocal(project: string): WakeLocal {
		const data: WakeLocal = { tasks: [], attention: [], outbox: [], failures: [] };
		const fail = (source: ReadFailure["source"], error: unknown) => {
			const failure = wakeLedgerFailure(source, error);
			if (!data.failures.some((f) => f.source === source && f.code === failure.code)) data.failures.push(failure);
		};
		try {
			const dir = path.join(this.dir, "tasks");
			for (const file of readdirSync(dir).filter((f) => /^T-\d+\.md$/.test(f))) {
				try {
					const text = readFileSync(path.join(dir, file), "utf8");
					const loose = Ledger.parseTask(text);
					const header = text.match(/^---\n([\s\S]*?)\n---/);
					const declared = [...(header?.[1] ?? "").matchAll(/^\s*project\s*:\s*(\S+)\s*$/gm)];
					if (declared.length === 1 && loose?.project && loose.project !== project) continue;
					const strict = Ledger.parseTask(text, true);
					if (!strict || strict.id !== file.slice(0, -3)) throw new WakeLedgerFormat();
					data.tasks.push({ ...strict, issue: wakeLink(strict.issue), pr: wakeLink(strict.pr) });
				} catch (error) {
					fail("tasks", error);
				}
			}
		} catch (error) {
			fail("tasks", error);
		}
		try {
			const attention = wakeJson(wakeReadText(path.join(this.dir, "attention.json")) ?? "[]");
			if (!Array.isArray(attention)) throw new WakeLedgerFormat();
			const seen = new Set<bigint>();
			for (const raw of attention as unknown[]) {
				if (!isObject(raw)) {
					fail("attention", new WakeLedgerFormat());
					continue;
				}
				if (typeof raw.project === "string" && raw.project && raw.project !== project) continue;
				const a = { ...raw, issue: raw.issue ?? "", pr: raw.pr ?? "", taskId: raw.taskId ?? "" };
				if (!wakeAttention(a) || seen.has(BigInt(a.id.slice(2)))) {
					fail("attention", new WakeLedgerFormat());
					continue;
				}
				seen.add(BigInt(a.id.slice(2)));
				data.attention.push({ ...a, issue: wakeLink(a.issue), pr: wakeLink(a.pr) });
			}
		} catch (error) {
			fail("attention", error);
		}
		try {
			const text = wakeReadText(path.join(this.dir, "outbox", `${project}.jsonl`)) ?? "";
			for (const line of text.split("\n").filter(Boolean)) {
				const item = wakeJson(line);
				if (
					!isObject(item) ||
					typeof item.content !== "string" ||
					!isObject(item.meta) ||
					!Object.values(item.meta).every((v) => typeof v === "string")
				)
					throw new WakeLedgerFormat();
				const meta = item.meta as Record<string, string>;
				if (meta.attention !== undefined) {
					const reply: Record<string, string> = {
						attention: meta.attention,
						issue: wakeLink(meta.issue),
						pr: wakeLink(meta.pr),
						task: meta.task ?? "",
					};
					if (meta.project !== undefined) reply.project = meta.project;
					if (meta.kind !== undefined) reply.kind = meta.kind;
					data.outbox.push(reply);
				}
			}
		} catch (error) {
			fail("outbox", error);
		}
		return data;
	}

	task(id: string): Task | null {
		const f = this.taskFile(id);
		return existsSync(f) ? Ledger.parseTask(readFileSync(f, "utf8")) : null;
	}

	findTaskByIssue(project: string, issue: string): Task | null {
		return this.tasks().find((t) => t.project === project && t.issue === issue && t.status !== "done") ?? null;
	}

	createTask(input: {
		project: string;
		title: string;
		issue?: string;
		status?: TaskStatus;
		next?: string;
		postMerge?: Task["postMerge"];
		releaseTag?: string;
		note?: string;
	}) {
		if (!validExtra(input)) throw Error("後工程の指定が不正です");
		const seq = this.state().taskSeq + 1;
		this.saveState({ taskSeq: seq });
		const t: Task = {
			id: `T-${pad(seq, 4)}`,
			project: input.project,
			issue: input.issue ?? "",
			pr: "",
			title: input.title,
			status: input.status ?? (input.issue ? "queued" : "inbox"),
			phase: "",
			waiting: "",
			created: this.iso(),
			updated: this.iso(),
			next: input.next ?? "",
			...(input.postMerge ? { postMerge: input.postMerge } : {}),
			...(input.releaseTag ? { releaseTag: input.releaseTag } : {}),
			history: [`${this.stamp()} ${input.note ?? "受け付け"}`],
		};
		writeAtomic(this.taskFile(t.id), Ledger.renderTask(t));
		this.journal(`${t.id} [${t.project}] 作成: ${t.title}${t.issue ? ` (#${t.issue})` : ""}`);
		return t;
	}

	updateTask(id: string, patch: Partial<Omit<Task, "id" | "history" | "created">>, note?: string): Task {
		const { task: t, text } = this.strictTask(id);
		const changes = { ...patch, updated: this.iso() };
		if (!validExtra(changes)) throw Error("台帳の追加項目が不正です");
		// 未知の項目や複数行の経緯を再構築で落とさない。値に含まれる $ 等は置換式として解釈しない。
		const end = text.indexOf("\n---\n", 4);
		const lines = text.slice(4, end).split("\n");
		let body = text.slice(end);
		for (const [key, value] of Object.entries(changes)) {
			if (key === "next") {
				body = body.replace(/^(\n---\n## 次にやること\n)[\s\S]*?(\n\n## 経緯\n)/, (_, a, b) => a + (value || "-") + b);
				continue;
			}
			if (value && /[\r\n]/.test(value)) throw Error("台帳のヘッダに改行は使えません");
			const index = lines.findIndex((l) => l.split(":", 1)[0]?.trim() === key);
			const line = `${key}: ${value ?? ""}`;
			if (index >= 0) lines[index] = line;
			else if (value) lines.push(line);
		}
		if (note) body += `${body.endsWith("\n") ? "" : "\n"}- ${this.stamp()} ${note}\n`;
		const output = `---\n${lines.join("\n")}${body}`;
		const next = Ledger.parseTask(output, true);
		if (!next || next.id !== id || next.project !== (patch.project ?? t.project)) throw new WakeLedgerFormat();
		for (const [key, value] of Object.entries(changes)) {
			const expected = key === "next" && value?.trim() === "-" ? "" : (value?.trim() ?? "");
			if ((next[key as keyof Task] ?? "") !== expected) throw new WakeLedgerFormat();
		}
		writeAtomic(this.taskFile(id), output);
		if (this.strictTask(id).text !== output) throw new WakeLedgerFormat();
		if (note) this.journal(`${id} [${next.project}] ${note}`);
		return next;
	}

	/** issue に対応するタスクを探し、無ければ作る（worker がキューから拾った Issue など） */
	ensureTaskForIssue(project: string, issue: string, title: string): Task {
		return (
			this.findTaskByIssue(project, issue) ??
			this.createTask({ project, issue, title, status: "queued", note: `#${issue} を台帳に追加` })
		);
	}

	// --- attention -----------------------------------------------------------------
	attention(): Attention[] {
		return readJson<Attention[]>(path.join(this.dir, "attention.json"), []);
	}

	strictAttention(): Attention[] {
		const file = path.join(this.dir, "attention.json");
		if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new WakeLedgerFormat();
		const list = wakeJson(wakeReadText(file) ?? "[]");
		const seen = new Set<string>();
		if (!Array.isArray(list)) throw new WakeLedgerFormat();
		for (const a of list as unknown[]) {
			if (
				!wakeAttention(a) ||
				seen.has(a.id) ||
				!/^A-[1-9]\d*$/.test(a.id) ||
				typeof a.title !== "string" ||
				typeof a.url !== "string" ||
				(a.taskId !== "" && !/^T-0*[1-9]\d*$/.test(a.taskId)) ||
				!validTimestamp(a.createdAt) ||
				(a.resolvedAt !== undefined && !validTimestamp(a.resolvedAt)) ||
				(a.handedAt !== undefined && !validTimestamp(a.handedAt)) ||
				(a.status === "open" && (a.resolvedAt || a.handedAt || a.answer))
			)
				throw new WakeLedgerFormat();
			seen.add(a.id);
		}
		return list;
	}

	listedAttention() {
		const md = wakeReadText(path.join(this.dir, "attention.md"));
		if (md === undefined) {
			if (existsSync(path.join(this.dir, "attention.json"))) throw new WakeLedgerFormat();
			return new Set<string>();
		}
		if (!md.startsWith("# あなた待ち\n\n")) throw new WakeLedgerFormat();
		return new Set([...md.matchAll(/^- \*\*(A-[1-9]\d*)\*\* /gm)].map((m) => m[1] as string));
	}

	handed(id: string) {
		const list = this.strictAttention();
		const a = list.find((x) => x.id === id);
		if (!a || a.status !== "resolved" || !a.answer?.trim() || !a.resolvedAt || a.handedAt) return;
		a.handedAt = this.iso();
		this.saveAttention(list);
		return a;
	}

	resolveMergedAttention(scope: MergeScope): Attention[] {
		const list = this.strictAttention();
		const matches = list.filter(
			(a) =>
				a.status === "open" &&
				a.kind === "merge" &&
				a.project === scope.project &&
				a.taskId === scope.taskId &&
				a.issue === scope.issue &&
				a.pr === scope.pr,
		);
		const a = matches[0];
		if (
			!a ||
			matches.length !== 1 ||
			a.id !== scope.attentionId ||
			!a.taskId ||
			![a.issue, a.pr].every((n) => /^[1-9]\d*$/.test(n))
		)
			return [];
		const t = this.strictTask(a.taskId).task;
		if (
			t.project !== a.project ||
			t.issue !== a.issue ||
			t.pr !== a.pr ||
			!this.wakeProjects().some((p) => p.name === a.project && p.repo === scope.repo)
		)
			return [];
		a.status = "resolved";
		a.resolvedAt = this.iso();
		a.answer = "（PR merged）";
		this.saveAttention(list);
		return [a];
	}

	refreshAttentionList() {
		this.writeAttentionList(this.strictAttention());
	}

	private saveAttention(list: Attention[]) {
		writeAtomic(path.join(this.dir, "attention.json"), `${JSON.stringify(list, null, 2)}\n`);
		this.writeAttentionList(list);
	}
	private writeAttentionList(list: Attention[]) {
		const open = list.filter((a) => a.status === "open");
		const md = open.length
			? open
					.map(
						(a) =>
							`- **${a.id}** [${a.project}] ${KIND_LABEL[a.kind]}${a.issue ? ` #${a.issue}` : a.pr ? ` PR #${a.pr}` : ""} ${a.title} — ${a.url}`,
					)
					.join("\n")
			: "（なし）";
		writeAtomic(path.join(this.dir, "attention.md"), `# あなた待ち\n\n${md}\n`);
	}

	/** 投稿のメッセージ ID から A を引く（分割投稿の2通目以降・対応済みも含む）。空文字や旧形式の undefined では一致させない */
	attentionByMessageId(messageId: string): Attention | undefined {
		if (!messageId) return undefined;
		return this.attention().find((x) => (x.messageIds ?? (x.messageId ? [x.messageId] : [])).includes(messageId));
	}

	openAttention(): Attention[] {
		return this.attention().filter(isOpenAttention);
	}

	/** attention=新しい依頼、resolved=それに置き換えられて閉じた古い依頼（engine が印を付けるため） */
	addAttention(input: Omit<Attention, "id" | "status" | "createdAt">): AddedAttention {
		const list = this.attention();
		const resolved: Attention[] = [];
		// 同じタスクの同じ種類は1つだけ開いておく（承認依頼の出し直しは古い方を置き換える）
		for (const a of list) {
			const samePr =
				!input.issue &&
				!input.taskId &&
				input.kind === "merge" &&
				input.pr &&
				!a.issue &&
				!a.taskId &&
				a.project === input.project &&
				a.pr === input.pr;
			if (a.status === "open" && a.kind === input.kind && ((a.taskId === input.taskId && input.taskId) || samePr)) {
				a.status = "resolved";
				a.resolvedAt = this.iso();
				a.answer = "（新しい依頼に置き換え）";
				resolved.push(a);
			}
		}
		const seq = this.state().attentionSeq + 1;
		this.saveState({ attentionSeq: seq });
		const a: Attention = { ...input, id: `A-${seq}`, status: "open", createdAt: this.iso() };
		list.push(a);
		this.saveAttention(list);
		this.journal(
			`${a.id} [${a.project}] ${KIND_LABEL[a.kind]}${a.issue ? ` #${a.issue}` : a.pr ? ` PR #${a.pr}` : ""}: ${a.title}`,
		);
		return { attention: a, resolved };
	}

	setAttentionMessage(id: string, messageId: string, messageIds?: string[]) {
		const list = this.attention();
		const a = list.find((x) => x.id === id);
		if (a) {
			a.messageId = messageId;
			if (messageIds) a.messageIds = messageIds;
			this.saveAttention(list);
		}
	}

	resolveAttention(id: string, answer: string): Attention {
		const list = this.attention();
		const a = list.find((x) => x.id.toLowerCase() === id.toLowerCase());
		if (!a) throw new Error(`${id} はありません`);
		if (a.status !== "open") throw new Error(`${a.id} は既に対応済みです（${a.answer ?? ""}）`);
		a.status = "resolved";
		a.resolvedAt = this.iso();
		a.answer = answer;
		this.saveAttention(list);
		this.journal(`${a.id} [${a.project}] 回答: ${answer}`);
		return a;
	}

	/** このタスクの開いている依頼を閉じ、今回閉じたものを返す（すでに閉じていたものは含めない） */
	resolveAttentionForTask(taskId: string, answer: string): Attention[] {
		const list = this.attention();
		const closed: Attention[] = [];
		for (const a of list) {
			if (a.status === "open" && a.taskId === taskId) {
				a.status = "resolved";
				a.resolvedAt = this.iso();
				a.answer = answer;
				closed.push(a);
			}
		}
		if (closed.length) this.saveAttention(list);
		return closed;
	}

	resolveAttentionForPr(project: string, pr: string, answer: string) {
		// Issue・setup 等の空 taskId は巻き込まない。
		for (const a of this.openAttention()) {
			if (a.project === project && a.pr === pr && a.kind === "merge" && !a.issue && !a.taskId)
				this.resolveAttention(a.id, answer);
		}
	}

	readNotices(): NoticeRecord[] {
		const file = path.join(this.dir, "task-reconcile.json");
		if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new WakeLedgerFormat();
		const text = wakeReadText(file);
		if (text === undefined) return [];
		const data = wakeJson(text);
		if (!isObject(data) || Object.keys(data).length !== 2 || data.version !== 1 || !Array.isArray(data.active))
			throw new WakeLedgerFormat();
		const seen = new Set<string>();
		for (const row of data.active as unknown[]) {
			if (
				!isObject(row) ||
				Object.keys(row).length !== 3 ||
				typeof row.key !== "string" ||
				seen.has(row.key) ||
				!validTimestamp(row.at) ||
				(row.stage !== "claimed" && row.stage !== "accepted")
			)
				throw new WakeLedgerFormat();
			const key = wakeJson(row.key);
			if (
				!Array.isArray(key) ||
				key.length !== 5 ||
				JSON.stringify(key) !== row.key ||
				!key[0] ||
				!key[2] ||
				!key.slice(0, 3).every((x) => typeof x === "string") ||
				!Array.isArray(key[3]) ||
				!key[3].length ||
				new Set(key[3]).size !== key[3].length ||
				!key[3].every((id: unknown) => typeof id === "string" && /^T-\d+$/.test(id)) ||
				typeof key[4] !== "string"
			)
				throw new WakeLedgerFormat();
			seen.add(row.key);
		}
		return data.active;
	}

	saveNotices(active: NoticeRecord[]) {
		writeAtomic(path.join(this.dir, "task-reconcile.json"), `${JSON.stringify({ version: 1, active })}\n`, 0o600);
	}

	// --- outbox（worker が起動していない間の指示） -------------------------------------
	enqueue(project: string, item: { content: string; meta: Record<string, string> }) {
		appendFileSync(
			path.join(this.dir, "outbox", `${project}.jsonl`),
			`${JSON.stringify({ ...item, at: this.iso() })}\n`,
		);
	}

	drain(project: string): { content: string; meta: Record<string, string> }[] {
		const f = path.join(this.dir, "outbox", `${project}.jsonl`);
		if (!existsSync(f)) return [];
		const items = readFileSync(f, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { content: string; meta: Record<string, string> });
		writeAtomic(f, "");
		return items;
	}

	// --- journal ---------------------------------------------------------------------
	journal(line: string) {
		const d = this.now();
		const f = path.join(
			this.dir,
			"journal",
			`${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}.md`,
		);
		appendFileSync(f, `- ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)} ${line}\n`);
	}

	/** 今日の journal に needle を含む行があるか（再起動後に、同じ試行 ID の行を二重に書かないための照合） */
	journalHas(needle: string): boolean {
		const d = this.now();
		const f = path.join(
			this.dir,
			"journal",
			`${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}.md`,
		);
		return existsSync(f) && readFileSync(f, "utf8").includes(needle);
	}

	// --- learnings（自己改善） ----------------------------------------------------------
	addLearning(l: Omit<Learning, "ts" | "promoted">): Learning {
		const entry: Learning = { ...l, ts: this.iso(), promoted: false };
		appendFileSync(path.join(this.dir, "learnings", "failures.jsonl"), `${JSON.stringify(entry)}\n`);
		this.journal(`学び [${l.project || "-"}] ${l.tag}: ${l.summary}`);
		return entry;
	}

	learnings(): Learning[] {
		const f = path.join(this.dir, "learnings", "failures.jsonl");
		if (!existsSync(f)) return [];
		return readFileSync(f, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Learning);
	}

	markPromoted(indexes: number[]) {
		const all = this.learnings().map((l, i) => (indexes.includes(i) ? { ...l, promoted: true } : l));
		writeAtomic(path.join(this.dir, "learnings", "failures.jsonl"), all.map((l) => `${JSON.stringify(l)}\n`).join(""));
	}

	rules(): string {
		const f = path.join(this.dir, "learnings", "rules.md");
		return existsSync(f) ? readFileSync(f, "utf8") : "";
	}

	setRules(content: string) {
		writeAtomic(path.join(this.dir, "learnings", "rules.md"), content.endsWith("\n") ? content : `${content}\n`);
		this.journal("仮ルールを更新");
	}

	// --- board -------------------------------------------------------------------------
	renderBoard(): string {
		const d = this.now();
		const tasks = this.tasks().filter((t) => t.status !== "done");
		const open = this.openAttention();
		const line = (t: Task) =>
			`  ${t.id} [${t.project}]${t.issue ? ` #${t.issue}` : ""} ${t.title}${t.phase ? `（${t.phase}）` : ""}`;
		const sections: string[] = [
			`📋 ボード（${pad(d.getMonth() + 1, 2)}/${pad(d.getDate(), 2)} ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)} 更新）`,
		];
		sections.push("■ あなた待ち");
		sections.push(
			open.length
				? open
						.map(
							(a) =>
								`  ${a.id} [${a.project}]${a.issue ? ` #${a.issue}` : ""} ${KIND_LABEL[a.kind]}${a.pr ? ` → PR #${a.pr}` : ""}`,
						)
						.join("\n")
				: "  （なし）",
		);
		const working = tasks.filter(isWorkingTask);
		sections.push("■ AI 作業中");
		sections.push(working.length ? working.map(line).join("\n") : "  （なし）");
		const queued = tasks.filter(isQueuedTask);
		sections.push("■ 次に着手");
		sections.push(queued.length ? queued.slice(0, 8).map(line).join("\n") : "  （なし）");
		const text = sections.join("\n");
		writeAtomic(path.join(this.dir, "board.md"), `${text}\n`);
		return text;
	}
}
