// リポジトリの登録（dle add）と、各セッションの起動コマンドの組み立て。

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Config,
	DEFAULT_FORCE_MAX_TOKENS,
	DEFAULT_WORKER_PERMISSION_MODE,
	DLE_TOOLS_RULE,
	expandHome,
	isWorkerPermissionMode,
	PLUGIN_SPEC,
	WORKER_PERMISSION_MODES,
	type WorkerPermissionMode,
} from "./config.ts";
import { modelArgs, readModelConfig, resolveModels } from "./harness-models.ts";
import type { Ledger, Project } from "./ledger.ts";
import type { RefreshCoverage } from "./refresh.ts";
import { releaseTagPattern, workerSettingsJson } from "./release.ts";
import { type SessionTarget, shq } from "./supervisor.ts";

import { resolveWorktreeRoot } from "./worktrees.ts";

/** 強制整理の読取だけが期限・出力上限・中断を渡す。省略した既存の呼出しは従来どおり（上限 10MiB・期限なし） */
export interface RunOptions {
	timeoutMs?: number;
	maxBuffer?: number;
	signal?: AbortSignal;
	waitForClose?: boolean;
}

export type Run = (
	cmd: string,
	args: string[],
	opts?: RunOptions,
) => Promise<{ ok: boolean; stdout: string; stderr: string; failure?: "timeout" | "invalid" }>;

export const run: Run = (cmd, args, opts) =>
	new Promise((resolve) => {
		let result: Awaited<ReturnType<Run>> | undefined;
		const child = execFile(
			cmd,
			args,
			{
				maxBuffer: opts?.maxBuffer ?? 10 * 1024 * 1024,
				...(opts?.timeoutMs ? { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const } : {}),
				...(opts?.signal && !opts.waitForClose ? { signal: opts.signal } : {}),
			},
			(err, stdout, stderr) => {
				result = { ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
				if (!opts?.waitForClose) resolve(result);
				else if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") result.failure = "invalid";
				else if (err?.killed && err.signal === "SIGKILL") result.failure = "timeout";
			},
		);
		if (opts?.waitForClose) {
			// execFile の abort は TERM で callback を先に呼ぶ。停止期限を守るため SIGKILL で中断し close まで待つ。
			const abort = () => child.kill("SIGKILL");
			const signal = opts.signal;
			child.once("close", () => {
				signal?.removeEventListener("abort", abort);
				resolve(result ?? { ok: false, stdout: "", stderr: "" });
			});
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
		}
	});

// extraArgs で mode を指定済みなら足さない（後から付けた方が勝つかは CLI の実装次第なので、二重に渡さない）
export function permissionModeArgs(mode: WorkerPermissionMode | null, extraArgs: string[]): string[] {
	if (mode === null) return [];
	const given = extraArgs.some(
		(a) => a === "--permission-mode" || a.startsWith("--permission-mode=") || a === "--dangerously-skip-permissions",
	);
	return given ? [] : ["--permission-mode", mode];
}

// extraArgs で --settings を指定済みなら足さない（二重に渡した場合の合流は CLI の実装次第のため）
export function settingsArgs(json: string, extraArgs: string[]): string[] {
	return extraArgs.some((a) => a === "--settings" || a.startsWith("--settings=")) ? [] : ["--settings", json];
}

export const RESERVED_NAMES = ["concierge", "engine"];

// 無人の worker が調べ物で止まらないよう、読むだけのコマンドは確認なしで通す
const READ_ONLY_COMMANDS = [
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"find",
	"grep",
	"rg",
	"jq",
	"git status",
	"git log",
	"git diff",
	"git show",
	"git branch",
	"git rev-parse",
	"gh issue view",
	"gh issue list",
	"gh pr view",
	"gh pr list",
	"gh pr checks",
	"gh run list",
	"gh run view",
];

const HARNESS_COMMANDS = [
	"harness-config",
	"harness-hook",
	"harness-phase",
	"harness-inbox",
	"harness-gate",
	"harness-merge",
	"harness-status",
	"harness-notify",
	"harness-labels",
	"harness-issue-md",
	// 読み取り専用の check / status
	"harness-codex-status",
];

// release.tagPattern を宣言したプロジェクトにだけ渡す許可。タグの push は harness-release の入口だけを通し、
// 公開は CI が行うので gh release は読取りだけ。HARNESS_COMMANDS には入れない（未宣言では出さない）
const RELEASE_COMMANDS = ["harness-release", "gh release view", "gh release list"];

// サブコマンド単位で許可するもの。harness-codex は start と stop だけで、引数（窓名・worktree・依頼ファイル）と
// 窓の所有はラッパーが検証する。Why not `Bash(harness-codex:*)`: 将来足されるサブコマンドまで無条件に通ってしまう
const HARNESS_SUBCOMMANDS = ["harness-codex start", "harness-codex stop"];

export function repoFromRemote(url: string): string {
	const trimmed = url
		.trim()
		.replace(/\.git$/, "")
		.replace(/^[^:]+:(?!\/\/)/, "/");
	const parts = trimmed.split("/").filter(Boolean);
	return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : "";
}

function projectName(dir: string, repo: string): string {
	const harness = path.join(dir, ".claude", "harness.json");
	if (existsSync(harness)) {
		try {
			const p = (JSON.parse(readFileSync(harness, "utf8")) as { project?: string }).project;
			if (p) return p;
		} catch {}
	}
	return repo.split("/")[1] || path.basename(dir);
}

export interface AddOptions {
	/** native モードで使うリポジトリ独自のループのコマンド（例: /parallel-cycle-loop） */
	native?: string;
	/** 独自のループがあっても dle の issue-loop で進める */
	harness?: boolean;
	tmuxSession?: string;
	name?: string;
}

/**
 * spec が owner/repo なら workspaceDir に clone（済みならそのまま）、パスなら既存の場所を使う。
 * どちらも GitHub の origin を持つ git リポジトリであることを確かめる。
 */
export async function resolveProject(
	spec: string,
	cfg: Pick<Config, "workspaceDir">,
	exec: Run = run,
	opts: AddOptions = {},
): Promise<Omit<Project, "addedAt">> {
	let dir: string;
	let repo: string;
	const looksLikePath = /^[~./]/.test(spec) || existsSync(spec);
	if (looksLikePath) {
		dir = path.resolve(expandHome(spec));
		const top = await exec("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
		if (!top.ok) throw new Error(`${dir} は git リポジトリではありません`);
		dir = top.stdout.trim();
		const remote = await exec("git", ["-C", dir, "remote", "get-url", "origin"]);
		repo = remote.ok ? repoFromRemote(remote.stdout) : "";
		if (!repo) throw new Error(`${dir} に GitHub の origin がありません（Issue ベースで進めるため必須です）`);
	} else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(spec)) {
		repo = spec;
		dir = path.join(cfg.workspaceDir, spec.split("/")[1] as string);
		if (!existsSync(dir)) {
			mkdirSync(cfg.workspaceDir, { recursive: true });
			const r = await exec("gh", ["repo", "clone", spec, dir]);
			if (!r.ok) throw new Error(`gh repo clone ${spec} に失敗しました: ${r.stderr.trim().slice(0, 300)}`);
		}
	} else {
		throw new Error(`「${spec}」はリポジトリとして解釈できません（owner/repo かパスで指定してください）`);
	}
	const name = opts.name || projectName(dir, repo);
	if (RESERVED_NAMES.includes(name) || !/^[A-Za-z0-9._-]+$/.test(name))
		throw new Error(`プロジェクト名「${name}」は使えません`);
	return {
		name,
		repo,
		path: dir,
		active: true,
		mode: opts.native ? "native" : "harness",
		...(opts.native ? { initialPrompt: opts.native } : {}),
		...(opts.harness && !opts.native ? { harnessOnly: true } : {}),
		...(opts.tmuxSession ? { tmuxSession: opts.tmuxSession } : {}),
	};
}

// ハーネスが作業用に置くもの。リポジトリの .gitignore を書き換えずに済むよう、コミットされない
// .git/info/exclude に足す（リポジトリ側には何も置かない、という方針のため）
const LOCAL_STATE = [".harness/", ".worktrees/"];

export function excludeLocalState(dir: string) {
	const file = path.join(dir, ".git", "info", "exclude");
	if (!existsSync(path.join(dir, ".git"))) return;
	mkdirSync(path.dirname(file), { recursive: true });
	const current = existsSync(file) ? readFileSync(file, "utf8") : "";
	const missing = LOCAL_STATE.filter((l) => !current.split("\n").includes(l));
	if (missing.length === 0) return;
	appendFileSync(
		file,
		`${current && !current.endsWith("\n") ? "\n" : ""}# discord-loop-engine の作業用\n${missing.join("\n")}\n`,
	);
}

function claudeCommand(cfg: Config, env: Record<string, string>, args: string[]): string {
	const envPart = Object.entries(env)
		.map(([k, v]) => `${k}=${shq(v)}`)
		.join(" ");
	// 入れ子の dle から起動した場合も、親の worker 用の起床担当を子に伝播させない。
	const unsetWake = process.env.DLE_ISSUE_LOOP_WAKE !== undefined && !Object.hasOwn(env, "DLE_ISSUE_LOOP_WAKE");
	return `env ${unsetWake ? "-u DLE_ISSUE_LOOP_WAKE " : ""}${envPart} ${[cfg.claudeBin, ...args].map(shq).join(" ")}`;
}

/** worker が Author identity unknown でコミットに失敗しないよう、engine の設定の作者を渡す。
 *  Why not: リポジトリごとの user.email を見て出し分けることはしない（設定されていれば常に渡す。Issue #1 の決定） */
export function gitIdentityEnv(cfg: Config): Record<string, string> {
	if (!cfg.git) return {};
	return {
		GIT_AUTHOR_NAME: cfg.git.name,
		GIT_AUTHOR_EMAIL: cfg.git.email,
		GIT_COMMITTER_NAME: cfg.git.name,
		GIT_COMMITTER_EMAIL: cfg.git.email,
	};
}

export function sessionTargets(cfg: Config, projects: Project[], ledger?: Ledger): SessionTarget[] {
	const globalModels = resolveModels(cfg);
	globalModels.warnings = [...new Set([...globalModels.warnings, ...(cfg.modelWarnings ?? [])])];
	const baseEnv = {
		DLE_MODELS: JSON.stringify(globalModels),
		DLE_HOME: cfg.home,
		DLE_CONFIG_HOME: cfg.home,
		DLE_SOCKET: cfg.socketPath,
	};
	const channelArgs = ["--dangerously-load-development-channels", PLUGIN_SPEC];
	const concierge: SessionTarget = {
		name: "concierge",
		cwd: path.join(cfg.home, "concierge"),
		command: claudeCommand(cfg, { ...baseEnv, DLE_ROLE: "concierge" }, [
			...modelArgs(globalModels.values.window, cfg.concierge.extraArgs),
			...channelArgs,
			"--allowedTools",
			DLE_TOOLS_RULE,
			// 窓口は Issue の起票と状況確認だけを gh で行う（コードは書かない）
			"Bash(gh issue create:*)",
			"Bash(gh issue view:*)",
			"Bash(gh issue list:*)",
			"Bash(gh issue comment:*)",
			"Bash(gh pr view:*)",
			"Bash(gh pr list:*)",
			"Bash(gh pr checks:*)",
			...cfg.concierge.allowedTools,
			...cfg.concierge.extraArgs,
		]),
		initialPrompt: "/discord-loop-engine:concierge",
		...(cfg.concierge.refresh.enabled
			? {
					refresh: {
						...cfg.concierge.refresh,
						prompt: "/discord-loop-engine:concierge refresh",
						idleSeconds: 180,
						cooldownMinutes: 30,
						waitForCodex: false,
						codexIgnoreAfterMinutes: 120,
						cwd: path.join(cfg.home, "concierge"),
					},
				}
			: {}),
	};
	const workers = projects
		.filter((p) => p.active)
		.map((p): SessionTarget => {
			const native = p.mode === "native";
			const profile = ledger?.profile(p) ?? null;
			const fromProfile = Array.isArray(profile?.permissions)
				? (profile.permissions as unknown[]).filter((x): x is string => typeof x === "string")
				: [];
			const release = releaseTagPattern(profile);
			const ready = ledger ? ledger.isReady(p) : true;
			const initialPrompt = native
				? (p.initialPrompt ?? "")
				: ready
					? cfg.worker.initialPrompt
					: `/discord-loop-engine:onboard${p.harnessOnly ? " harness" : ""}`;
			let worktreeRoot: string | undefined;
			let startupError: string | undefined;
			let models = globalModels;
			// プロジェクトの上書きが優先。null はフラグを渡さない
			// （?? は null も既定に倒すので使わない）
			let permissionMode: WorkerPermissionMode | null =
				cfg.worker.permissionMode === undefined ? DEFAULT_WORKER_PERMISSION_MODE : cfg.worker.permissionMode;
			if (p.permissionMode === null || isWorkerPermissionMode(p.permissionMode)) permissionMode = p.permissionMode;
			else if (p.permissionMode !== undefined)
				startupError = `${p.name}: projects.json の permissionMode が不正です: ${JSON.stringify(p.permissionMode)}（${WORKER_PERMISSION_MODES.join(" / ")} / null）`;
			try {
				const profilePath = ledger?.effectiveProfilePath(p);
				if (profilePath) readModelConfig(profilePath);
				models = resolveModels(cfg, profile?.models);
			} catch (error) {
				startupError = `${p.name}: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (!native) {
				try {
					worktreeRoot = resolveWorktreeRoot({
						repoRoot: p.path,
						home: cfg.home,
						project: p.name,
						worktreeRoot: profile?.worktreeRoot,
					});
				} catch (error) {
					startupError = `${p.name}: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			return {
				...(startupError ? { startupError } : {}),
				name: p.name,
				cwd: p.path,
				...(p.tmuxSession ? { tmuxSession: p.tmuxSession } : {}),
				command: startupError
					? ""
					: `${worktreeRoot ? `mkdir -p -- ${shq(worktreeRoot)} && exec ` : ""}${claudeCommand(
							cfg,
							{
								...baseEnv,
								DLE_MODEL_PROFILE: ledger?.effectiveProfilePath(p) ?? "",
								...gitIdentityEnv(cfg),
								DLE_ROLE: "worker",
								DLE_PROJECT: p.name,
								DLE_LOOP: native ? "native" : "harness",
								...(!native && cfg.worker.wake?.enabled !== false ? { DLE_ISSUE_LOOP_WAKE: "engine" } : {}),
							},
							[
								...(worktreeRoot ? ["--add-dir", worktreeRoot] : []),
								...modelArgs(models.values.tick, cfg.worker.extraArgs),
								// Why not 末尾: --allowedTools は可変長で、後ろに置くと規則の続きとして読まれる恐れがある
								...permissionModeArgs(permissionMode, cfg.worker.extraArgs),
								// 分類器に回った harness-merge / harness-release を、入口経由に限って許す趣旨を渡す
								...(native ? [] : settingsArgs(workerSettingsJson(p.name, release), cfg.worker.extraArgs)),
								...channelArgs,
								"--allowedTools",
								DLE_TOOLS_RULE,
								// ハーネスの入口は確認なしで通す（離席中にここで止まらないように）。どれもガード付きで、
								// harness-merge は人の承認記録が無ければマージしない。native では使わないので渡さない
								...(native ? [] : [...HARNESS_COMMANDS, ...HARNESS_SUBCOMMANDS].map((c) => `Bash(${c}:*)`)),
								...(!native && release.state === "declared" ? RELEASE_COMMANDS.map((c) => `Bash(${c}:*)`) : []),
								...READ_ONLY_COMMANDS.map((c) => `Bash(${c}:*)`),
								...fromProfile,
								...(p.allow ?? []),
								...cfg.worker.extraArgs,
							],
						)}`,
				initialPrompt,
				...(!native && !startupError && ready && cfg.worker.wake?.enabled !== false ? { wake: { enabled: true } } : {}),
				...(!native && !startupError && ready && cfg.worker.refresh.enabled
					? {
							refresh: {
								...cfg.worker.refresh,
								forceMaxTokens: cfg.worker.refresh.forceMaxTokens ?? DEFAULT_FORCE_MAX_TOKENS,
								prompt: initialPrompt,
								worktreeRoot,
								maxEvents: 0,
								waitForCodex: true,
								cwd: p.path,
							},
						}
					: {}),
			};
		});
	return [concierge, ...workers];
}

/** 起動対象から落ちたprojectも記録する。command/prompt/cwdは私有診断にも複製しない。 */
export function refreshCoverage(
	cfg: Config,
	projects: Project[],
	targets: SessionTarget[],
	ledger?: Ledger,
): RefreshCoverage[] {
	const settings = (r: NonNullable<SessionTarget["refresh"]>): NonNullable<RefreshCoverage["settings"]> => ({
		maxTokens: r.maxTokens,
		maxEvents: r.maxEvents,
		contextPercent: r.contextPercent,
		idleSeconds: r.idleSeconds,
		cooldownMinutes: r.cooldownMinutes,
		codexIgnoreAfterMinutes: r.codexIgnoreAfterMinutes,
		waitForCodex: r.waitForCodex,
		...(r.forceMaxTokens !== undefined ? { forceMaxTokens: r.forceMaxTokens } : {}),
	});
	const concierge = targets.find((t) => t.name === "concierge");
	return [
		{
			project: "concierge",
			reason: cfg.concierge.refresh.enabled ? "eligible" : "refresh-disabled",
			enabled: cfg.concierge.refresh.enabled,
			settings: concierge?.refresh
				? settings(concierge.refresh)
				: {
						maxTokens: cfg.concierge.refresh.maxTokens,
						maxEvents: cfg.concierge.refresh.maxEvents,
						contextPercent: cfg.concierge.refresh.contextPercent,
						idleSeconds: 180,
						cooldownMinutes: 30,
						codexIgnoreAfterMinutes: 120,
						waitForCodex: false,
					},
		},
		...projects.map((p): RefreshCoverage => {
			const t = targets.find((t) => t.name === p.name);
			const ready = ledger ? ledger.isReady(p) : true;
			return {
				project: p.name,
				mode: p.mode,
				ready,
				enabled: cfg.worker.refresh.enabled,
				reason: !p.active
					? "inactive"
					: p.mode === "native"
						? "native"
						: t?.startupError
							? "startup-error"
							: !ready
								? "not-ready"
								: !cfg.worker.refresh.enabled
									? "refresh-disabled"
									: "eligible",
				settings: t?.refresh
					? settings(t.refresh)
					: {
							maxTokens: cfg.worker.refresh.maxTokens,
							maxEvents: 0,
							contextPercent: cfg.worker.refresh.contextPercent,
							idleSeconds: cfg.worker.refresh.idleSeconds,
							cooldownMinutes: cfg.worker.refresh.cooldownMinutes,
							codexIgnoreAfterMinutes: cfg.worker.refresh.codexIgnoreAfterMinutes,
							waitForCodex: true,
							forceMaxTokens: cfg.worker.refresh.forceMaxTokens ?? DEFAULT_FORCE_MAX_TOKENS,
						},
			};
		}),
	];
}

const HARNESS_LABELS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "harness-labels");

/** 調査タスクが無ければ作る（登録し直し・モードの切り替えで重複させない） */
export function ensureOnboardingTask(ledger: Ledger, project: string, note: string) {
	const open = ledger
		.tasks()
		.some((t) => t.project === project && t.title.startsWith("プロジェクトの調査") && t.status !== "done");
	if (open) return;
	ledger.createTask({
		project,
		title: "プロジェクトの調査と設定",
		status: "ai-working",
		next: "worker がリポジトリを調べて設定の案を作り、A-番号で確認を求める",
		note,
	});
}

/** harness:* ラベルを作る（冪等）。失敗したら理由を返す */
export async function ensureLabels(project: Pick<Project, "repo">, exec: Run = run): Promise<string | null> {
	const r = await exec(HARNESS_LABELS, ["--repo", project.repo]);
	return r.ok
		? null
		: `harness:* ラベルを作れませんでした（${r.stderr.trim().slice(0, 200)}）。gh の権限を確認してください`;
}

/**
 * dle add の本体（engine の project_add と、engine が止まっているときの CLI の両方から使う）。
 * 登録 → 作業用ファイルを git の除外に足す → 設定が確定済みの harness ならラベルを作る → 設定が無ければ調査タスクを作る。
 */
export async function registerProject(
	ledger: Ledger,
	cfg: Pick<Config, "workspaceDir">,
	spec: string,
	opts: AddOptions = {},
	exec: Run = run,
): Promise<{ project: Project; ready: boolean; notes: string[] }> {
	const resolved = await resolveProject(spec, cfg, exec, opts);
	const prev = ledger.projects().find((p) => p.name === resolved.name);
	// 登録し直しでは、明示されなかった項目（native の設定など）を引き継ぐ
	const project = ledger.upsertProject(
		prev && !opts.native && !opts.harness
			? { ...prev, path: resolved.path, repo: resolved.repo, active: true }
			: { ...prev, ...resolved, ...(opts.harness ? { initialPrompt: undefined, tmuxSession: undefined } : {}) },
	);
	const notes: string[] = [];
	excludeLocalState(project.path);
	const ready = ledger.isReady(project);
	// 設定が未確定なら作らない。調査の結果 native（リポジトリ独自のループ）になるかもしれず、
	// その場合は使わないラベルをリポジトリに残すことになるため（確定時に profile_activate で作る）
	if (project.mode === "harness" && ready) {
		const err = await ensureLabels(project, exec);
		if (err) notes.push(err);
	}
	if (!ready) ensureOnboardingTask(ledger, project.name, "設定が無いため調査から始める");
	ledger.journal(`[${project.name}] プロジェクトを登録（${project.repo} / ${project.path} / ${project.mode}）`);
	return { project, ready, notes };
}
