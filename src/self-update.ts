// マージした変更を、動いている engine に反映する。
// harness-merge のマージ成功直後に `trigger` が呼ばれ、対象なら detached の `run` が
// 実運用 checkout の fast-forward → 依存の導入 → dle.service の再起動 → 死活確認（失敗なら巻き戻し）を行う。
// 起動に使う経路は systemctl restart だけ。dle up・dle start・tmux は使わない（二重起動を作らない）。
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readSelfUpdateLenient } from "./config.ts";
import { probe } from "./engine-probe.ts";
import { dleHome } from "./protocol.ts";

export type Exec = (
	cmd: string,
	args: string[],
	opts?: { cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface Deps {
	exec: Exec;
	probe: (socketPath: string) => Promise<boolean>;
	sleep: (ms: number) => Promise<void>;
	notify: (body: string, url: string) => Promise<void>;
	log: (line: string) => void;
}

export type Outcome =
	| { kind: "up-to-date" }
	| { kind: "updated"; from: string; to: string; commits: number; plugin?: { from: string; to: string } }
	| { kind: "refused"; reason: "dirty" | "branch" | "diverged" | "fetch-failed" }
	| { kind: "deps-failed"; from: string; to: string }
	| { kind: "rolled-back"; from: string; to: string; recovered: boolean };

export interface RunArgs {
	checkout: string;
	service: string;
	branch: string;
	socketPath: string;
	/** owner/repo（compare URL 用） */
	repo: string;
}

const HEALTH_TRIES = 30;
const HEALTH_INTERVAL_MS = 1_000;
const STABLE_WAIT_MS = 10_000;
const MAX_RERUNS = 3;

export const realExec: Exec = (cmd, args, opts) =>
	new Promise((resolve) => {
		execFile(cmd, args, { cwd: opts?.cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr) });
		});
	});

/** git の remote URL を owner/repo（小文字）にする。GitHub 以外・解釈できないものは null */
export function normalizeRepo(url: string): string | null {
	const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export interface TriggerFacts {
	configured: boolean;
	prState: string;
	prBase: string;
	branch: string;
	mergedRepo: string;
	originUrl: string;
}

export function decideTrigger(f: TriggerFacts): "skip" | "run" {
	if (!f.configured) return "skip";
	if (f.prState !== "MERGED" || f.prBase !== f.branch) return "skip";
	const merged = normalizeRepo(f.mergedRepo) ?? f.mergedRepo.trim().toLowerCase();
	const origin = normalizeRepo(f.originUrl);
	return origin !== null && merged !== "" && merged === origin ? "run" : "skip";
}

export function runArgv(a: RunArgs & { [k: string]: unknown }): string[] {
	return [
		"run",
		"--checkout",
		a.checkout,
		"--service",
		a.service,
		"--branch",
		a.branch,
		"--socket",
		a.socketPath,
		"--repo",
		a.repo,
	];
}

export function parseRunArgv(argv: string[]): RunArgs {
	const get = (flag: string): string => {
		const i = argv.indexOf(flag);
		const v = i >= 0 ? argv[i + 1] : undefined;
		if (v === undefined) throw new Error(`${flag} がありません`);
		return v;
	};
	return {
		checkout: get("--checkout"),
		service: get("--service"),
		branch: get("--branch"),
		socketPath: get("--socket"),
		repo: get("--repo"),
	};
}

const short = (sha: string) => sha.slice(0, 7);

async function pluginVersion(deps: Deps, ck: string, rev: string): Promise<string | null> {
	const r = await deps.exec("git", ["-C", ck, "show", `${rev}:.claude-plugin/plugin.json`]);
	if (r.code !== 0) return null;
	try {
		const v = (JSON.parse(r.stdout) as { version?: unknown }).version;
		return typeof v === "string" ? v : null;
	} catch {
		return null;
	}
}

async function service(deps: Deps, name: string): Promise<{ active: boolean; pid: number }> {
	const r = await deps.exec("systemctl", ["--user", "show", name, "-p", "ActiveState", "-p", "MainPID"]);
	const kv = new Map(r.stdout.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
	return { active: r.code === 0 && kv.get("ActiveState") === "active", pid: Number(kv.get("MainPID") ?? 0) || 0 };
}

/** 再起動後の死活確認。新しい MainPID が welcome を返し、10 秒後も同じ状態なら true */
async function waitHealthy(deps: Deps, a: RunArgs, beforePid: number): Promise<boolean> {
	const ok = async (samePid?: number): Promise<number | null> => {
		const s = await service(deps, a.service);
		if (!s.active || s.pid === 0) return null;
		if (samePid === undefined ? s.pid === beforePid : s.pid !== samePid) return null;
		return (await deps.probe(a.socketPath)) ? s.pid : null;
	};
	for (let i = 0; i < HEALTH_TRIES; i++) {
		const pid = await ok();
		if (pid !== null) {
			await deps.sleep(STABLE_WAIT_MS);
			return (await ok(pid)) !== null;
		}
		await deps.sleep(HEALTH_INTERVAL_MS);
	}
	return false;
}

async function restartAndCheck(deps: Deps, a: RunArgs): Promise<boolean> {
	const before = (await service(deps, a.service)).pid;
	const r = await deps.exec("systemctl", ["--user", "restart", a.service]);
	if (r.code !== 0) {
		deps.log(`systemctl restart が失敗しました: ${r.stderr.trim()}`);
		return false;
	}
	return waitHealthy(deps, a, before);
}

async function install(deps: Deps, ck: string): Promise<boolean> {
	const r = await deps.exec("npm", ["ci", "--omit=dev"], { cwd: ck });
	if (r.code !== 0) deps.log(`npm ci が失敗しました: ${r.stderr.trim()}`);
	return r.code === 0;
}

export async function runUpdate(a: RunArgs, deps: Deps): Promise<Outcome> {
	const git = (...args: string[]) => deps.exec("git", ["-C", a.checkout, ...args]);
	const compare = (from: string, to: string) => `https://github.com/${a.repo}/compare/${short(from)}...${short(to)}`;
	const refuse = async (reason: Extract<Outcome, { kind: "refused" }>["reason"], text: string): Promise<Outcome> => {
		await deps.notify(text, `https://github.com/${a.repo}`);
		return { kind: "refused", reason };
	};

	const head = await git("symbolic-ref", "--short", "HEAD");
	if (head.code !== 0 || head.stdout.trim() !== a.branch)
		return refuse("branch", `実運用 checkout が \`${a.branch}\` にいないため、engine の自動反映をしませんでした。`);
	const status = await git("status", "--porcelain", "--untracked-files=no");
	if (status.code !== 0 || status.stdout.trim() !== "")
		return refuse("dirty", "実運用 checkout に未コミットの変更があるため、engine の自動反映をしませんでした。");
	const fetched = await git("fetch", "origin", a.branch);
	if (fetched.code !== 0) {
		deps.log(`git fetch が失敗しました: ${fetched.stderr.trim()}`);
		return refuse("fetch-failed", "origin から取得できなかったため、engine の自動反映をしませんでした。");
	}
	const old = (await git("rev-parse", "HEAD")).stdout.trim();
	const next = (await git("rev-parse", `origin/${a.branch}`)).stdout.trim();
	if (old === next) return { kind: "up-to-date" };
	if ((await git("merge-base", "--is-ancestor", old, next)).code !== 0)
		return refuse("diverged", "実運用 checkout が origin と分岐しているため、engine の自動反映をしませんでした。");

	const depsChanged =
		(await git("diff", "--name-only", old, next, "--", "package.json", "package-lock.json")).stdout.trim() !== "";
	const [pFrom, pTo] = [await pluginVersion(deps, a.checkout, old), await pluginVersion(deps, a.checkout, next)];
	const commits = Number((await git("rev-list", "--count", `${old}..${next}`)).stdout.trim()) || 0;

	const merged = await git("merge", "--ff-only", next);
	if (merged.code !== 0) {
		deps.log(`git merge --ff-only が失敗しました: ${merged.stderr.trim()}`);
		return refuse("diverged", "fast-forward できなかったため、engine の自動反映をしませんでした。");
	}
	// reset --keep は作業ツリーの変更と衝突すると拒否する。戻せていないなら、戻したと言わず再起動にも進まない
	const reset = async (): Promise<boolean> => {
		const r = await git("reset", "--keep", old);
		if (r.code !== 0) deps.log(`git reset --keep が失敗しました: ${r.stderr.trim()}`);
		return r.code === 0;
	};
	if (depsChanged && !(await install(deps, a.checkout))) {
		const reverted = await reset();
		if (reverted) await install(deps, a.checkout);
		await deps.notify(
			reverted
				? `依存の導入に失敗したため反映しませんでした（\`${short(old)}\` のまま。再起動していません）。`
				: `依存の導入に失敗しましたが、\`${short(old)}\` に戻せませんでした（checkout は \`${short(next)}\` のまま。再起動していません）。実運用 checkout を確認してください。`,
			compare(old, next),
		);
		return { kind: "deps-failed", from: old, to: next };
	}

	if (await restartAndCheck(deps, a)) {
		const plugin = pFrom && pTo && pFrom !== pTo ? { from: pFrom, to: pTo } : undefined;
		let body = `engine を更新しました: \`${short(old)}\` → \`${short(next)}\`（${commits} コミット）`;
		if (plugin)
			body += `\nplugin が v${plugin.from} → v${plugin.to} に上がりました。plugin の更新と \`dle restart\` が必要です。`;
		await deps.notify(body, compare(old, next));
		return { kind: "updated", from: old, to: next, commits, ...(plugin ? { plugin } : {}) };
	}

	if (!(await reset())) {
		await deps.notify(
			`engine を \`${short(next)}\` に更新しましたが応答がなく、\`${short(old)}\` に巻き戻せませんでした（checkout は \`${short(next)}\` のまま。再起動していません）。実運用 checkout と \`journalctl --user -u ${a.service}\` を確認してください。`,
			compare(old, next),
		);
		return { kind: "rolled-back", from: old, to: next, recovered: false };
	}
	if (depsChanged) await install(deps, a.checkout);
	const recovered = await restartAndCheck(deps, a);
	let body = `engine を \`${short(next)}\` に更新しましたが応答がないため \`${short(old)}\` に戻しました。\`journalctl --user -u ${a.service}\` を確認してください。`;
	if (!recovered) body += "\n戻した後も応答がありません。";
	await deps.notify(body, compare(old, next));
	return { kind: "rolled-back", from: old, to: next, recovered };
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** lock で直列化して runUpdate する。実行中に別のジョブが来たら pending を残し、終わりに最大 3 回までやり直す */
export async function runLocked(a: RunArgs, deps: Deps, home: string): Promise<Outcome[]> {
	const lock = path.join(home, "self-update.lock");
	const pending = path.join(home, "self-update.pending");
	mkdirSync(home, { recursive: true });
	const take = (): boolean => {
		for (let i = 0; i < 2; i++) {
			try {
				const fd = openSync(lock, "wx", 0o600);
				writeFileSync(fd, String(process.pid));
				closeSync(fd);
				return true;
			} catch {
				const pid = Number.parseInt(readFileSafe(lock), 10);
				if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
				try {
					unlinkSync(lock);
				} catch {}
			}
		}
		return false;
	};
	if (!take()) {
		writeFileSync(pending, "");
		deps.log("別の反映ジョブが実行中のため、終了後の再実行を予約しました");
		return [];
	}
	const results: Outcome[] = [];
	try {
		for (let i = 0; i < MAX_RERUNS; i++) {
			if (i > 0 && !existsSync(pending)) break;
			try {
				unlinkSync(pending);
			} catch {}
			results.push(await runUpdate(a, deps));
		}
	} finally {
		try {
			unlinkSync(lock);
		} catch {}
	}
	return results;
}

function readFileSafe(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function flag(argv: string[], name: string): string | undefined {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
}

const harnessBin = (name: string) => path.join(import.meta.dirname, "..", "bin", name);

async function trigger(argv: string[]): Promise<number> {
	const home = dleHome();
	const cfg = readSelfUpdateLenient(home);
	if (!cfg) return 0;
	const pr = flag(argv, "--pr");
	if (!pr || !/^[1-9][0-9]*$/.test(pr)) return 0;
	const view = await realExec("gh", ["pr", "view", pr, "--json", "state,baseRefName"]);
	if (view.code !== 0) return 0;
	let prState = "";
	let prBase = "";
	try {
		const j = JSON.parse(view.stdout) as { state?: string; baseRefName?: string };
		prState = String(j.state ?? "");
		prBase = String(j.baseRefName ?? "");
	} catch {
		return 0;
	}
	let mergedRepo = (await realExec(harnessBin("harness-config"), [".repo"])).stdout.trim();
	if (!mergedRepo)
		mergedRepo = (
			await realExec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
		).stdout.trim();
	const origin = await realExec("git", ["-C", cfg.checkout, "remote", "get-url", "origin"]);
	const facts: TriggerFacts = {
		configured: true,
		prState,
		prBase,
		branch: cfg.branch,
		mergedRepo,
		originUrl: origin.code === 0 ? origin.stdout : "",
	};
	if (decideTrigger(facts) === "skip") return 0;
	const repo = normalizeRepo(origin.stdout) ?? mergedRepo;
	const logPath = path.join(home, "self-update.log");
	const log = openSync(logPath, "a", 0o600);
	try {
		const child = spawn(process.execPath, [import.meta.filename, ...runArgv({ ...cfg, repo })], {
			detached: true,
			stdio: ["ignore", log, log],
			env: process.env,
			cwd: process.cwd(),
		});
		child.unref();
	} finally {
		closeSync(log);
	}
	return 0;
}

async function run(argv: string[]): Promise<number> {
	const a = parseRunArgv(argv);
	const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
	const deps: Deps = {
		exec: realExec,
		probe: async (socketPath) => (await probe(socketPath, process.cwd(), AbortSignal.timeout(4_000))) === "ok",
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		notify: async (body, url) => {
			const r = await realExec(harnessBin("harness-notify"), [
				"--event",
				"info",
				"--title",
				"engine の自動反映",
				"--url",
				url,
				"--body",
				body,
			]);
			log(`通知 ${r.code === 0 ? "ok" : `失敗(${r.code})`}: ${body}`);
		},
		log,
	};
	const results = await runLocked(a, deps, dleHome());
	log(`完了: ${JSON.stringify(results)}`);
	return 0;
}

if (import.meta.main) {
	const [sub, ...rest] = process.argv.slice(2);
	try {
		process.exitCode = sub === "trigger" ? await trigger(rest) : sub === "run" ? await run(rest) : 2;
	} catch (e) {
		process.stderr.write(`self-update: ${(e as Error).message}\n`);
		process.exitCode = 1;
	}
}
