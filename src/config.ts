// engine の設定。リポジトリには置かず ~/.discord-loop-engine/config.json に置く
// （Bot トークンや Discord の ID はマシン固有で、秘密情報を含むため）。
// トークンは環境変数 DISCORD_BOT_TOKEN、無ければ同じディレクトリの .env の DISCORD_BOT_TOKEN=...

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseStrictJson } from "./harness-json.ts";
import { DEFAULT_ROLE_MODELS, type ModelOverrides, resolveModels, validateModels } from "./harness-models.ts";
import { DEFAULT_WORKER_LIMIT, type WorkerLimit } from "./limit.ts";
import { dleHome, socketPath } from "./protocol.ts";

export const PLUGIN_SPEC = "plugin:discord-loop-engine@discord-loop-engine";
// reply などの dle ツールを許可確認なしで使えるようにする（離席中に返事だけで止まらないように）
export const DLE_TOOLS_RULE = "mcp__plugin_discord-loop-engine_dle";

// worker に渡してよい permission mode。bypassPermissions・dontAsk・plan は入れない
// （bypass は安全柵を外す。dontAsk は確認の代わりに全部拒否して作業が進まない。plan は編集しない）
export const WORKER_PERMISSION_MODES = ["auto", "acceptEdits", "default", "manual"] as const;
export type WorkerPermissionMode = (typeof WORKER_PERMISSION_MODES)[number];
export const DEFAULT_WORKER_PERMISSION_MODE: WorkerPermissionMode = "auto";

export function isWorkerPermissionMode(v: unknown): v is WorkerPermissionMode {
	return typeof v === "string" && (WORKER_PERMISSION_MODES as readonly string[]).includes(v);
}

export interface GitIdentity {
	name: string;
	email: string;
}

export interface WorkerRefresh {
	enabled: boolean;
	maxTokens: number;
	/** harness-phase の遷移直後に、この量を超えていたら強制で整理する。0 で強制だけ無効。optional（型付きの既存リテラルを壊さない。省略は 250000） */
	forceMaxTokens?: number;
	contextPercent: number;
	idleSeconds: number;
	cooldownMinutes: number;
	codexIgnoreAfterMinutes: number;
}

export const DEFAULT_FORCE_MAX_TOKENS = 250000;

export interface Config {
	models?: ModelOverrides;
	/** 既定で埋める前の旧指定を保持し、出典を区別する */
	legacyModels?: { window?: unknown; tick?: unknown };
	/** 旧空文字の診断を起動時にも維持する */
	modelWarnings?: string[];
	home: string;
	socketPath: string;
	channelIds: string[];
	defaultChannelId: string;
	allowedUserIds: string[];
	permissionRelay: boolean;
	tmuxSession: string;
	workspaceDir: string;
	claudeBin: string;
	concierge: {
		model: string;
		extraArgs: string[];
		allowedTools: string[];
		/** 件数または文脈量が閾値以上で、待機を確認したら /clear する */
		refresh: { enabled: boolean; maxTokens: number; maxEvents: number; contextPercent: number };
	};
	worker: {
		model: string | null;
		extraArgs: string[];
		/** 起動時に渡す permission mode。未指定は既定（auto）、null はフラグを渡さない。optional（型付きの既存リテラルを壊さない） */
		permissionMode?: WorkerPermissionMode | null;
		initialPrompt: string;
		refresh: WorkerRefresh;
		wake?: { enabled: boolean };
		/** 使用量の上限表示の検出。optional（型付きの既存リテラルを壊さない） */
		limit?: WorkerLimit;
	};
	retro: { everyDoneTasks: number; everyDays: number; promoteAfter: number };
	board: { enabled: boolean };
	/** worker が git commit するときの作者。任意（型付きの Config リテラルを壊さない）。null は未設定 */
	git?: GitIdentity | null;
	/** マージ承認の投稿に付けると OK になる絵文字。未指定は既定（🙆‍♂️）、null は無効。optional（型付きの Config リテラルを壊さない） */
	reactionEmoji?: string | null;
	/** 読み取り専用の Web ダッシュボード。optional（型付きの Config リテラルを壊さない）。未設定は無効 */
	dashboard?: { enabled: boolean; host: string; port: number; allowedHosts: string[] };
	/** マージ後に実運用 checkout を更新して engine を再起動する設定。optional（型付きの Config リテラルを壊さない）。未設定・null は無効 */
	selfUpdate?: SelfUpdateConfig | null;
	/** 窓口の依頼の完了通知。optional（型付きの Config リテラルを壊さない）。未設定は 30 分 */
	dispatch?: { overdueMinutes: number };
}

export interface SelfUpdateConfig {
	checkout: string;
	service: string;
	branch: string;
}

export const DASHBOARD_DEFAULTS = { enabled: false, host: "127.0.0.1", port: 4870, allowedHosts: [] as string[] };

export const CONFIG_TEMPLATE = {
	models: { ...DEFAULT_ROLE_MODELS },
	channelIds: ["000000000000000000"],
	allowedUserIds: ["000000000000000000"],
	permissionRelay: false,
	tmuxSession: "dle",
	workspaceDir: "~/dle/workspaces",
	concierge: { model: "sonnet", refresh: { enabled: true, maxTokens: 150000, maxEvents: 40, contextPercent: 15 } },
	worker: {
		model: "sonnet",
		extraArgs: [],
		// auto / acceptEdits / default / manual。null で --permission-mode を渡さない
		permissionMode: DEFAULT_WORKER_PERMISSION_MODE as WorkerPermissionMode | null,
		refresh: {
			enabled: true,
			maxTokens: 150000,
			forceMaxTokens: DEFAULT_FORCE_MAX_TOKENS,
			contextPercent: 15,
			idleSeconds: 180,
			cooldownMinutes: 30,
			codexIgnoreAfterMinutes: 120,
		},
		// 上限表示の検出。patterns / resetPatterns を足すと文言を差し替えられる（README 参照）
		limit: { enabled: true },
	},
	retro: { everyDoneTasks: 5, everyDays: 7, promoteAfter: 3 },
	board: { enabled: true },
	// 空は未設定として扱う。個人情報は雛形に書かない
	git: { name: "", email: "" },
};

/** 名前とメールの両方がそろっているときだけ採る。片方だけだと git が別の作者と組み合わせてしまうため */
function readGit(v: unknown): GitIdentity | null {
	if (typeof v !== "object" || v === null) return null;
	const { name, email } = v as Record<string, unknown>;
	return typeof name === "string" && name.trim() && typeof email === "string" && email.trim() ? { name, email } : null;
}

/** 正規表現の文字列の配列。不正なものがあれば errors に積む */
function readPatterns(v: unknown, d: string[], key: string, errors: string[]): string[] {
	if (v === undefined) return d;
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
		errors.push(`worker.limit.${key}: 正規表現の文字列の配列にしてください`);
		return d;
	}
	for (const p of v as string[]) {
		try {
			new RegExp(p, "i");
		} catch {
			errors.push(`worker.limit.${key}: 不正な正規表現です: ${p}`);
		}
	}
	return v as string[];
}

export function expandHome(p: string): string {
	return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** selfUpdate の検査。未設定は null、不正は理由、有効なら正規化した値。loadConfig（厳格）と trigger（緩い）で共有する */
export function checkSelfUpdate(v: unknown): { ok: SelfUpdateConfig } | { error: string } | null {
	if (v === undefined || v === null) return null;
	if (typeof v !== "object" || Array.isArray(v)) return { error: "selfUpdate: オブジェクトにしてください" };
	const o = v as Record<string, unknown>;
	if (typeof o.checkout !== "string" || o.checkout === "")
		return { error: "selfUpdate.checkout: 実運用 checkout の絶対パス（~/ 始まり可）の文字列にしてください" };
	const checkout = expandHome(o.checkout);
	if (!path.isAbsolute(checkout)) return { error: "selfUpdate.checkout: 絶対パス（または ~/ 始まり）にしてください" };
	const name = (value: unknown, key: string, fallback: string): string | { error: string } => {
		if (value === undefined) return fallback;
		if (typeof value !== "string" || value === "" || value.startsWith("-"))
			return { error: `selfUpdate.${key}: 空でなく、- で始まらない文字列にしてください` };
		return value;
	};
	const service = name(o.service, "service", "dle.service");
	if (typeof service !== "string") return service;
	const branch = name(o.branch, "branch", "main");
	if (typeof branch !== "string") return branch;
	return { ok: { checkout, service, branch } };
}

/** socketPath の解決。engine は config.json の値を優先して待ち受ける */
export function resolveSocketPath(raw: Record<string, unknown>, home: string): string {
	return typeof raw.socketPath === "string" ? raw.socketPath : socketPath(home);
}

/** trigger 専用。config.json の selfUpdate と socketPath だけを見る。throw せず、不正・無効は null */
export function readSelfUpdateLenient(home = dleHome()): (SelfUpdateConfig & { socketPath: string }) | null {
	try {
		const raw = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as unknown;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
		const r = raw as Record<string, unknown>;
		const checked = checkSelfUpdate(r.selfUpdate);
		if (!checked || "error" in checked) return null;
		return { ...checked.ok, socketPath: resolveSocketPath(r, home) };
	} catch {
		return null;
	}
}

export function readToken(home = dleHome()): string {
	if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN.trim();
	const envFile = path.join(home, ".env");
	if (!existsSync(envFile)) return "";
	const line = readFileSync(envFile, "utf8")
		.split("\n")
		.reverse()
		.find((l) => /^\s*DISCORD_BOT_TOKEN\s*=/.test(l));
	if (!line) return "";
	return line
		.slice(line.indexOf("=") + 1)
		.trim()
		.replace(/^["']|["']$/g, "");
}

const isIdList = (v: unknown): v is string[] =>
	Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && /^\d+$/.test(x));

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function loadConfig(home = dleHome()): Config {
	const file = path.join(home, "config.json");
	if (!existsSync(file)) throw new Error(`設定ファイルがありません: ${file}（dle init で雛形を作れます）`);
	const raw = parseStrictJson(readFileSync(file, "utf8"), "models") as Record<string, unknown>;
	const models = validateModels(raw.models);
	const errors: string[] = [];
	if (!isIdList(raw.channelIds)) errors.push("channelIds: Discord のチャンネル ID（数字の文字列）を1つ以上");
	if (!isIdList(raw.allowedUserIds))
		errors.push("allowedUserIds: 中継を許す Discord ユーザー ID（数字の文字列）を1つ以上");
	let reactionEmoji: string | null | undefined;
	if (raw.reactionEmoji === undefined) reactionEmoji = undefined;
	else if (raw.reactionEmoji === false) reactionEmoji = null;
	else if (typeof raw.reactionEmoji === "string" && raw.reactionEmoji.trim() !== "")
		reactionEmoji = raw.reactionEmoji.trim();
	else errors.push("reactionEmoji: 絵文字1つの文字列、または false（リアクションでの OK を無効にする）");
	const dashRaw = (raw.dashboard ?? {}) as Record<string, unknown>;
	if (raw.dashboard !== undefined && (typeof raw.dashboard !== "object" || raw.dashboard === null))
		errors.push("dashboard: オブジェクトにしてください");
	if (
		dashRaw.port !== undefined &&
		!(Number.isInteger(dashRaw.port) && (dashRaw.port as number) >= 0 && (dashRaw.port as number) <= 65535)
	)
		errors.push("dashboard.port: 0〜65535 の整数にしてください");
	if (dashRaw.enabled !== undefined && typeof dashRaw.enabled !== "boolean")
		errors.push("dashboard.enabled: true か false にしてください");
	if (dashRaw.host !== undefined && (typeof dashRaw.host !== "string" || dashRaw.host.trim() === ""))
		errors.push("dashboard.host: ホスト名の文字列にしてください");
	if (
		dashRaw.allowedHosts !== undefined &&
		!(Array.isArray(dashRaw.allowedHosts) && dashRaw.allowedHosts.every((x) => typeof x === "string"))
	)
		errors.push("dashboard.allowedHosts: 文字列の配列にしてください");
	const selfUpdate = checkSelfUpdate(raw.selfUpdate);
	if (selfUpdate && "error" in selfUpdate) errors.push(selfUpdate.error);
	let permissionMode: WorkerPermissionMode | null;
	const pmRaw = (raw.worker as Record<string, unknown> | null | undefined)?.permissionMode;
	if (pmRaw === undefined) permissionMode = DEFAULT_WORKER_PERMISSION_MODE;
	else if (pmRaw === null) permissionMode = null;
	else if (isWorkerPermissionMode(pmRaw)) permissionMode = pmRaw;
	else {
		permissionMode = DEFAULT_WORKER_PERMISSION_MODE;
		errors.push(`worker.permissionMode: ${WORKER_PERMISSION_MODES.join(" / ")}、または null（フラグを渡さない）`);
	}
	// 強制整理の閾値は明示値の不正を黙って既定へ戻さない（戻すと、止めたつもりの強制整理が有効になる）
	const forceRaw = (
		(raw.worker as Record<string, unknown> | null | undefined)?.refresh as Record<string, unknown> | null | undefined
	)?.forceMaxTokens;
	if (forceRaw !== undefined && !(typeof forceRaw === "number" && Number.isSafeInteger(forceRaw) && forceRaw >= 0))
		errors.push("worker.refresh.forceMaxTokens: 0 以上の整数にしてください（0 で強制整理だけ無効）");
	if (errors.length) throw new Error(`設定が不正です（${file}）:\n- ${errors.join("\n- ")}`);
	const channelIds = raw.channelIds as string[];
	const c = (raw.concierge ?? {}) as Record<string, unknown>;
	const cr = (c.refresh ?? {}) as Record<string, unknown>;
	const w = (raw.worker ?? {}) as Record<string, unknown>;
	const wr = (w.refresh ?? {}) as Record<string, unknown>;
	const ww = (w.wake ?? {}) as Record<string, unknown>;
	const wl = (w.limit ?? {}) as Record<string, unknown>;
	const limit: WorkerLimit = {
		enabled: typeof wl.enabled === "boolean" ? wl.enabled : DEFAULT_WORKER_LIMIT.enabled,
		patterns: readPatterns(wl.patterns, DEFAULT_WORKER_LIMIT.patterns, "patterns", errors),
		resetPatterns: readPatterns(wl.resetPatterns, DEFAULT_WORKER_LIMIT.resetPatterns, "resetPatterns", errors),
		tailLines:
			typeof wl.tailLines === "number" && Number.isInteger(wl.tailLines) && wl.tailLines > 0
				? wl.tailLines
				: DEFAULT_WORKER_LIMIT.tailLines,
		wakeIntervalMinutes:
			typeof wl.wakeIntervalMinutes === "number" &&
			Number.isFinite(wl.wakeIntervalMinutes) &&
			wl.wakeIntervalMinutes > 0
				? wl.wakeIntervalMinutes
				: DEFAULT_WORKER_LIMIT.wakeIntervalMinutes,
		wakeMaxAttempts:
			typeof wl.wakeMaxAttempts === "number" && Number.isInteger(wl.wakeMaxAttempts) && wl.wakeMaxAttempts >= 0
				? wl.wakeMaxAttempts
				: DEFAULT_WORKER_LIMIT.wakeMaxAttempts,
	};
	if (errors.length) throw new Error(`設定が不正です（${file}）:\n- ${errors.join("\n- ")}`);
	const r = (raw.retro ?? {}) as Record<string, unknown>;
	const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
	const nonnegative = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
	const percent = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 100 ? v : 15);
	const resolved = resolveModels({ models, concierge: { model: c.model }, worker: { model: w.model } });
	return {
		models,
		modelWarnings: resolved.warnings,
		legacyModels: { window: c.model, tick: w.model },
		home,
		socketPath: resolveSocketPath(raw, home),
		channelIds,
		defaultChannelId: typeof raw.defaultChannelId === "string" ? raw.defaultChannelId : (channelIds[0] as string),
		allowedUserIds: raw.allowedUserIds as string[],
		permissionRelay: raw.permissionRelay === true,
		tmuxSession: typeof raw.tmuxSession === "string" ? raw.tmuxSession : "dle",
		workspaceDir: expandHome(typeof raw.workspaceDir === "string" ? raw.workspaceDir : "~/dle/workspaces"),
		claudeBin: typeof raw.claudeBin === "string" ? raw.claudeBin : "claude",
		concierge: {
			model: typeof c.model === "string" && c.model.trim() ? c.model : "sonnet",
			extraArgs: strList(c.extraArgs),
			allowedTools: strList(c.allowedTools),
			refresh: {
				// 旧設定で maxEvents: 0 にしていた利用者は、明示しない限り無効のままにする。
				enabled: typeof cr.enabled === "boolean" ? cr.enabled : cr.maxEvents !== 0,
				maxTokens: nonnegative(cr.maxTokens, 150000),
				maxEvents: nonnegative(cr.maxEvents, 40),
				contextPercent: percent(cr.contextPercent),
			},
		},
		worker: {
			model: typeof w.model === "string" && w.model.trim() ? w.model : "sonnet",
			extraArgs: strList(w.extraArgs),
			permissionMode,
			initialPrompt: typeof w.initialPrompt === "string" ? w.initialPrompt : "/discord-loop-engine:issue-loop",
			wake: { enabled: typeof ww.enabled === "boolean" ? ww.enabled : true },
			limit,
			refresh: {
				enabled: typeof wr.enabled === "boolean" ? wr.enabled : true,
				maxTokens: nonnegative(wr.maxTokens, 150000),
				forceMaxTokens: typeof forceRaw === "number" ? forceRaw : DEFAULT_FORCE_MAX_TOKENS,
				contextPercent: percent(wr.contextPercent),
				idleSeconds: num(wr.idleSeconds, 180),
				cooldownMinutes: num(wr.cooldownMinutes, 30),
				codexIgnoreAfterMinutes: num(wr.codexIgnoreAfterMinutes, 120),
			},
		},
		retro: {
			everyDoneTasks: num(r.everyDoneTasks, 5),
			everyDays: num(r.everyDays, 7),
			promoteAfter: num(r.promoteAfter, 3),
		},
		board: { enabled: (raw.board as Record<string, unknown> | undefined)?.enabled !== false },
		dispatch: {
			overdueMinutes: num((raw.dispatch as Record<string, unknown> | undefined)?.overdueMinutes, 30),
		},
		git: readGit(raw.git),
		selfUpdate: selfUpdate && "ok" in selfUpdate ? selfUpdate.ok : null,
		...(reactionEmoji !== undefined ? { reactionEmoji } : {}),
		dashboard: {
			enabled: dashRaw.enabled === true,
			host: typeof dashRaw.host === "string" ? dashRaw.host.trim() : DASHBOARD_DEFAULTS.host,
			port: typeof dashRaw.port === "number" ? dashRaw.port : DASHBOARD_DEFAULTS.port,
			allowedHosts: Array.isArray(dashRaw.allowedHosts) ? (dashRaw.allowedHosts as string[]) : [],
		},
	};
}
