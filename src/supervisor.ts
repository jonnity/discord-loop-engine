// 窓口と各 worker の Claude Code セッションを tmux のウィンドウで起動し続ける。
// tmux を使うのは、セッションを engine から切り離して動かし続けつつ、人間が
// `tmux attach -t dle` でいつでも同じ画面を覗いて手で操作できるようにするため。

import { execFile } from "node:child_process";
import path from "node:path";
import { DEFAULT_FORCE_MAX_TOKENS } from "./config.ts";
import {
	type BoundaryActivity,
	type ClaudeSession,
	type ContextInspection,
	contextReader,
	type TranscriptContext,
} from "./context.ts";
import { DEFAULT_WORKER_LIMIT, detectLimit, type WorkerLimit } from "./limit.ts";
import { forcePressure, pressure, type RefreshDecision, type RefreshPressure, type RefreshReason } from "./refresh.ts";

import {
	capturePlaceholderEvidence,
	classifyPrompt,
	createPlaceholderRendererVerifier,
	strictEmptyPrompt as emptyPrompt,
	ghostOnlyPrompt,
	inspectPrompt,
	mayHavePlaceholder,
	type PromptEvidence,
	type RendererVerifier,
	type StyledPromptEvidence,
	samePlaceholder,
	stillPlaceholderPane,
} from "./refresh-prompt.ts";

import {
	channelHead,
	classifyDevChannelScreen,
	DEFER_NOTICE_AFTER_MS,
	deferNoticeDue,
	type PromptView,
	type ScreenNotice,
	safeHead,
} from "./wake-diagnostics.ts";
import { withinDirectory } from "./worktrees.ts";

export type { PromptView, ScreenNotice } from "./wake-diagnostics.ts";

const RESTART_WINDOW_MS = 10 * 60_000;
const MAX_RESTARTS = 3;
const REGISTER_TIMEOUT_MS = 3 * 60_000;
// --dangerously-load-development-channels は起動のたびに確認画面を出す（Claude Code 2.1.306 で確認）。
// 既定の選択肢が「I am using this for local development」なので Enter だけ送る。
// フォルダの信頼・MCP サーバーの承認・ログインは自動で答えない（初回に人が tmux で答える）。
const DEV_CHANNEL_PROMPT = "I am using this for local development";
// 許可確認で止まっている画面の目印
const PERMISSION_PROMPTS = ["Do you want to proceed?", "Do you want to make this edit", "Do you want to create"];
// 応答の途中に出る目印（この間は /clear を入れない）
const WORKING_MARK = "esc to interrupt";
/** 上限中の自動の起こしを要求するときの理由（`limited` の間はこの理由でしか送らない） */
const LIMIT_REASON = "limit";
// 旧版向けの表記も残す。画面だけで待機を決めず、内部ファイルの idle と併用する。
const CONTEXT_LEFT = [/Context left until auto-compact: (\d+)%/i, /(\d+)% context left/i, /(\d+)% until auto-compact/i];

/** idle の worker に送る文字列。定数のみを送り、Discord・Issue・target 由来の文字列は send-keys に入れない（入力注入を避けるため） */
export const WAKE_PROMPT = "/discord-loop-engine:issue-loop";
const WAKE_MAX_REASONS = 10;

export interface WakeTarget {
	enabled: true;
}

interface WakeState {
	reasons: Map<string, WakeEvent>;
	periodic?: PeriodicWake;
	/** Codex 終了を契機にした要求。reasons と別枠なので WAKE_MAX_REASONS の追い出しを受けない */
	codex?: CodexWake;
	since: number | null;
	lastSentAt: number | null;
	sending: boolean;
	enterOnly: boolean;
	unknownNotified: boolean;
	/** 見送りが続いている間の計測（メモリのみ。通知の判断にだけ使い、送信の許可には使わない） */
	defer: DeferRun | null;
}

/** 見送りの継続。sinceMs は monotonicNow の値。lastView は表示専用で、画面の抜粋を含むので journal に書かない */
type DeferRun = {
	sinceMs: number;
	lastDetail: WakeDetail;
	lastView: PromptView;
	lastNotice: { atMs: number; view: PromptView } | null;
	/** Codex は試行ごとに送信枠を外すので、要求がまだ有効かを見るための関数だけ持つ（要求は再登録しない） */
	codexCurrent?: () => boolean;
};

export type WakeDetail =
	| "busy"
	| "unknown"
	| "refresh"
	| "limit"
	| "min-interval"
	| "offline"
	| "send-error"
	| "in-flight"
	| "input"
	| "permission"
	| "capture-failed"
	| "screen-changing"
	| "session-busy"
	| "cwd-mismatch"
	| "transcript-recent";
export type WakeSend = {
	project: string;
	causes: string[];
	decisions: string[];
};
type WakeEvent = { decisionId?: string; queued?: string[]; deferred?: (detail: WakeDetail) => void };
export type CodexWake = {
	isCurrent: () => boolean;
	sent: (sendId?: string) => void;
	deferred: (detail: WakeDetail) => void;
};
export type PeriodicWake = {
	decisionId: string;
	isCurrent: () => boolean;
	beforeInput: () => void;
	deferred: (detail: WakeDetail) => void;
};

export interface RefreshResult {
	success: boolean;
	reason: string;
}

export interface RefreshTarget {
	worktreeRoot?: string;
	prompt: string;
	maxTokens: number;
	/** harness-phase の遷移直後の強制整理の閾値。0 で無効。窓口には付けない（付いていても窓口は強制しない） */
	forceMaxTokens?: number;
	maxEvents: number;
	contextPercent: number;
	idleSeconds: number;
	cooldownMinutes: number;
	waitForCodex: boolean;
	codexIgnoreAfterMinutes: number;
	cwd: string;
}

/** 入力欄（末尾 15 行の最後の ❯ 行）の文字。❯ 行が無い、または区切り線までの下に続きの入力があれば null */
function inputText(pane: string): string | null {
	const lines = pane.split("\n").slice(-15);
	const index = lines.findLastIndex((line) => /^\s*❯/.test(line));
	if (index < 0) return null;
	const below = lines.slice(index + 1);
	const divider = below.findIndex((line) => /^\s*[─━-]{3,}\s*$/.test(line));
	if (!(divider < 0 ? below : below.slice(0, divider)).every((line) => !line.trim())) return null;
	return (/^\s*❯\s?(.*)$/.exec(lines[index] ?? "")?.[1] ?? "").trim();
}

/**
 * 起こしてよいかの判定（純関数）。肯定的な証拠が揃ったときだけ真にし、未知の画面は偽に倒す。
 * why が "unknown" で始まるのは「判定できない」場合（journal に残す）。
 * typed を渡すと「入力欄が空」の代わりに「入力欄が typed と一致」を求める（Enter だけの再送用）。
 */
export function wakeReadiness(input: {
	panes: [string, string] | null;
	session: ClaudeSession | null;
	cwd: string;
	transcript: TranscriptContext | null;
	now: number;
	quietMs: number;
	typed?: string;
	/** 属性付き capture（入力欄に文字があるときだけ撮る）。淡色の候補だけなら空欄と同じ扱い */
	styled?: string | null;
}): { ready: boolean; why: string; detail?: WakeDetail } {
	const no = (why: string, detail?: WakeDetail) => ({ ready: false, why, detail });
	if (!input.panes) return no("画面を取得できない", "capture-failed");
	const [a, b] = input.panes;
	if (a !== b) return no("画面が動いている", "screen-changing");
	if (b.includes(WORKING_MARK)) return no("作業中", "busy");
	if ([...PERMISSION_PROMPTS, DEV_CHANNEL_PROMPT].some((p) => b.includes(p))) return no("確認画面", "permission");
	if (
		input.typed === undefined
			? !(emptyPrompt(b) || (input.styled ? ghostOnlyPrompt(input.styled, b) : false))
			: inputText(b) !== input.typed
	)
		return no("入力欄が空でない", "input");
	if (!input.session) return no("unknown: セッションを読めない", "unknown");
	if (input.session.status !== "idle") return no("status が idle でない", "session-busy");
	if (path.resolve(input.session.cwd) !== path.resolve(input.cwd)) return no("cwd が違う", "cwd-mismatch");
	if (!input.transcript) return no("unknown: 会話ログを読めない", "unknown");
	if (
		input.now - input.transcript.mtimeMs < input.quietMs ||
		input.now - input.transcript.subagentMtimeMs < input.quietMs
	)
		return no("直前まで動いていた", "transcript-recent");
	return { ready: true, why: "" };
}

function screenContext(pane: string): { tokens: number | null; left: number | null } {
	const uncached = /~([\d.]+)k uncached/i.exec(pane);
	const remaining = CONTEXT_LEFT.map((re) => re.exec(pane)).find(Boolean);
	const used = /(\d+)% context used/i.exec(pane);
	const left = remaining ? Number(remaining[1]) : used ? 100 - Number(used[1]) : null;
	const tokens = uncached ? Number(uncached[1]) * 1000 : null;
	return {
		tokens: tokens !== null && Number.isFinite(tokens) ? tokens : null,
		left: left !== null && left >= 0 && left <= 100 ? left : null,
	};
}

/** 強制整理・idle 候補の読取では期限と中断を渡す。既存の呼出し（引数1つ）の挙動は変えない */
export interface TmuxOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	maxBuffer?: number;
}

export type Tmux = (args: string[], opts?: TmuxOptions) => Promise<{ ok: boolean; stdout: string; stderr?: string }>;

export function tmuxRunner(timeoutMs?: number): Tmux {
	return (args, opts) =>
		new Promise((resolve) => {
			execFile(
				"tmux",
				args,
				{
					timeout: opts?.timeoutMs ?? timeoutMs,
					killSignal: "SIGKILL",
					...(opts?.signal ? { signal: opts.signal } : {}),
					...(opts?.maxBuffer ? { maxBuffer: opts.maxBuffer } : {}),
				},
				(err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
			);
		});
}

/** 強制整理が実際に見る Codex 窓の一覧。window_id・名前・pane_id・pane_dead・cwd・wrapper が付ける @dle_wt */
const CODEX_PANE_FORMAT = "#{window_id}\t#{window_name}\t#{pane_id}\t#{pane_dead}\t#{pane_current_path}\t#{@dle_wt}";

export type RefreshWaitState = "clear" | "busy" | "unknown";

/**
 * 強制整理の Codex 判定（純関数）。idle の判定（120分で無視）と違い、時間では除外を解かない。
 * live な pane が1つでも登録 main / worktreeRoot 配下（cwd か @dle_wt）にあれば busy。
 * pane_dead=1 だけなら実行中ではない。行が壊れていれば unknown。
 * Why not harness-codex-status: 「none」が列挙失敗と不在を分けられないので、許可の証拠にできない。
 */
export function classifyCodexPanes(stdout: string, roots: string[]): RefreshWaitState {
	let busy = false;
	let unknown = false;
	for (const line of stdout.split("\n")) {
		if (line === "") continue;
		const f = line.split("\t");
		if (f.length !== 6 || !f[0] || !f[1] || !f[2] || (f[3] !== "0" && f[3] !== "1") || !f[4]) {
			unknown = true;
			continue;
		}
		const cwd = f[4];
		const wt = f[5] ?? "";
		const owned = roots.some((root) => withinDirectory(root, cwd) || (wt !== "" && withinDirectory(root, wt)));
		if (!owned || f[3] !== "0") continue;
		if (/^codex-(spec|impl)-/.test(f[1])) busy = true;
		// supervisor 自身の窓（dle-*）は Codex ではない。それ以外で登録 root 配下の live な窓は、
		// 手動改名された Codex かもしれないので所属不明として見送る（@dle_wt が root 配下のときだけ。名前だけで clear にしない）
		// cwd が root 配下なだけ（@dle_wt 無し）の shell・エディタ・engine 窓は無関係（harness-codex は必ず @dle_wt を付ける）
		else if (wt !== "" && !f[1].startsWith("dle-") && roots.some((root) => withinDirectory(root, wt))) unknown = true;
	}
	if (busy) return "busy";
	return unknown ? "unknown" : "clear";
}

export interface SessionTarget {
	startupError?: string;
	name: string; // "concierge" または プロジェクト名
	cwd: string;
	command: string; // シェルで実行する1行
	initialPrompt: string;
	/** worker・窓口の待機中に文脈を整理する設定 */
	refresh?: RefreshTarget;
	/** 既定以外の tmux セッションで起動したいとき（そのリポジトリのスクリプトが特定のセッション名を前提にしている場合） */
	tmuxSession?: string;
	/** idle の worker を engine が起こす対象（harness・ready の worker のみ）。送る文字列は WAKE_PROMPT 固定 */
	wake?: WakeTarget;
}

export function windowName(name: string) {
	return `dle-${name}`;
}

/** シェルの1引数として安全に渡せる形にする */
export function shq(s: string): string {
	return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

interface SlotState {
	restarts: number[];
	spawnedAt: number | null;
	waitingNotified: boolean;
	gaveUp: boolean;
	needsPrompt: boolean;
	devPromptAnswered: boolean;
	/** 開発用 channel の確認に Enter を送っている間（同期的に立てて二重送信を防ぐ） */
	devSending: boolean;
	/** 開発用 channel の確認で人へ知らせた種別（待機ごと。起動し直し・接続で空に戻す） */
	devWarned: Set<"unexpected" | "send-error" | "timeout">;
	/** 起動時刻が無い（engine 再起動後に引き継いだ）窓で、最初に未接続を見た時刻 */
	offlineSince: number | null;
	stuckTicks: number;
	stuckNotified: boolean;
	lastRefreshAt: number | null;
	transitionSession: string | null;
	unknownSession: string | null;
	codexSince: Map<string, number>;
	refreshing: boolean;
	wake: WakeState;
	/** onRegistered が初期プロンプトを入れる間（5 秒待ち＋送信）だけ真 */
	promptPending: boolean;
	/** 画面に上限表示が出ている間だけ真（メモリのみ。台帳には書かない） */
	limited: boolean;
	limitMisses: number;
	limitSince: number | null;
	limitResetText: string | null;
	/** 起こしを送れた回数・次に要求してよい時刻・最後に送った時刻・あきらめ済み（このエピソード内。clearLimit で戻す） */
	limitAttempts: number;
	limitNextAt: number | null;
	limitLastWakeAt: number | null;
	limitGaveUp: boolean;
}

/** engine が発行する、harness-phase の遷移1回に結び付いた整理の機会（メモリだけ。再起動後に復活させない） */
export interface PhaseBoundary {
	id: string;
	project: string;
	issue: string;
	phase: string;
	sequence: number;
	pid: string;
	sessionId: string;
	requestedAt: number;
	expiresAt: number;
	generation: number;
}

/** 強制整理の最終確認。signal は shutdown と絶対期限の両方で abort される（I/O を含めて期限を守る） */
export type PhaseFinalCheck = (signal: AbortSignal) => Promise<RefreshReason | null>;

export type PhaseProbe =
	| { ok: true; pid: string; sessionId: string; pressure: RefreshPressure; codex: RefreshWaitState }
	| { ok: false; reason: RefreshReason };

export interface PhaseRefreshOutcome {
	success: boolean;
	reason: RefreshReason;
}

type PhaseStep =
	| { kind: "wait" }
	| { kind: "abort"; reason: RefreshReason }
	| { kind: "go"; pid: string; sessionId: string; pane: string; tokens: number | null };

/** 強制整理の安全確認の上限回数（100ms 刻みで最大 30 秒） */
const PHASE_MAX_POLLS = 300;
/** 強制整理の読取1回の上限 */
const PHASE_READ_TIMEOUT_MS = 2000;

interface RefreshDecisionContext {
	prompt?: PromptEvidence;
	session?: string;
	pressure?: RefreshPressure;
}

export interface LimitedEntry {
	name: string;
	since: number;
	resetText: string | null;
}

// 最後の起こしを送ってから、その結果が画面に出るのを待つ猶予（約 3 tick）。この後もまだ上限ならあきらめる
const LIMIT_GIVE_UP_GRACE_MS = 90_000;

// 2 回連続（約 1 分）で上限表示が消えたら解除する。一瞬の描画の揺れで通知の回数管理を壊さないため
const LIMIT_CLEAR_MISSES = 2;

export interface SupervisorOptions {
	tmuxSession: string;
	targets: () => SessionTarget[];
	tmux: Tmux;
	isLive: (name: string) => boolean;
	notify: (name: string, text: string) => void;
	/** 前回の /clear 以降に流し込んだ件数と、最後にやり取りした時刻 */
	activity?: (name: string) => { events: number; lastAt: number };
	/** /clear の前後に呼ぶ（その間に届いたものは engine が溜めておき、終わってから渡す） */
	onRefresh?: (name: string, phase: "start" | "done", result?: RefreshResult) => void;
	onRefreshSkipped?: (name: string, reason: string) => void;
	/** ローカル診断専用。配送・整理の可否には使わない */
	onRefreshDecision?: (decision: RefreshDecision) => void;
	refreshObservationTimeoutMs?: number;
	diagnosticTmux?: Tmux;
	/** 合成試験で実行ファイルの照合を差し替える。通常は確認済みビルドの一覧を使う */
	verifyPlaceholderRenderer?: RendererVerifier;
	readBoundaryActivity?: (session: ClaudeSession, boundaryId: string) => Promise<BoundaryActivity>;
	/** 強制整理の安全確認の間隔（ms）・静止確認の待ち（ms）・arm からの絶対期限（ms）。試験で縮める */
	phasePollMs?: number;
	phaseQuietMs?: number;
	phaseDeadlineMs?: number;
	inspectSession?: (pid: string) => Promise<ContextInspection<ClaudeSession>>;
	inspectTranscript?: (session: ClaudeSession) => Promise<ContextInspection<TranscriptContext>>;
	readSession?: (pid: string) => Promise<ClaudeSession | null>;
	readTranscript?: (session: ClaudeSession) => Promise<TranscriptContext | null>;
	clearConfirmMs?: number;
	wait?: (ms: number) => Promise<void>;
	log?: (msg: string) => void;
	now?: () => number;
	promptDelayMs?: number;
	/** 起こしを見送った・確かめられなかったときに呼ぶ（journal 用） */
	onWakeSkipped?: (name: string, reason: string) => void;
	/** 見送りが続いたとき・開発用 channel の確認に自動で答えられないときに、画面の抜粋付きで人へ知らせる。抜粋は記録に残さない */
	onScreenNotice?: (name: string, notice: ScreenNotice) => void;
	/** 見送りの継続時間の計測用の単調時計（既定は performance.now）。ファイル時刻の比較に使う now とは別 */
	monotonicNow?: () => number;
	wakeProbeMs?: number;
	wakeQuietMs?: number;
	wakeMinIntervalMs?: number;
	wakeVerifyMs?: number;
	/** 上限表示の検出設定。省略・undefined は既定値 */
	limit?: WorkerLimit;
	/** 上限エピソードの開始時に1回だけ呼ぶ（その時点で上限中の全 worker） */
	onLimit?: (entries: LimitedEntry[]) => void;
	/** 自動の起こしをあきらめたとき。上限エピソードにつき1回だけ（その tick で新たにあきらめた全 worker の名前） */
	onLimitGaveUp?: (e: { names: string[]; attempts: number }) => void;
}

/** 診断観測の最小間隔。tick（30秒）より十分小さくしないと、29.9秒間隔のtickで観測が落ちる。 */
const OBSERVATION_MIN_INTERVAL_MS = 20000;

interface IdlePrompt {
	prompt: PromptEvidence;
	placeholder?: StyledPromptEvidence;
}

interface RefreshPanePin {
	paneId: string;
	stillCurrent: () => Promise<boolean>;
}

export class Supervisor {
	private wakeObserver?: (send: WakeSend) => unknown;
	private diagnosticsEnabled: boolean;
	private observationLastAt = new Map<string, number>();
	private observing = new Set<string>();
	private diagnosticJobs = new Set<Promise<void>>();
	/** 強制整理を待機中の project。通常 tick の maybeRefresh・wake はこの間だけ見送る */
	private phaseArmed = new Set<string>();
	private phaseController = new AbortController();
	private o: Required<SupervisorOptions>;
	private state = new Map<string, SlotState>();
	private startedAt: number;
	private startupErrors = new Map<string, string>();
	private ticking = false;
	private waking = false;
	/** 停止を始めたら以後は確認画面へ Enter を送らない */
	private stopping = false;
	/** 現在の上限エピソードで通知済みか。全員が解除されたら戻す */
	private limitNotified = false;
	/** 現在の上限エピソードであきらめ通知を出したか。limitNotified と同じ所で戻す */
	private limitGaveUpNotified = false;
	/** 今の tick で新たにあきらめた slot（finishLimitTick で通知にまとめる） */
	private limitGaveUpNow: string[] = [];

	constructor(opts: SupervisorOptions) {
		this.diagnosticsEnabled = opts.onRefreshDecision !== undefined;
		// channel の接続直後は入力欄がまだ準備できていないことがあるため、少し待ってから入力する
		this.o = {
			...contextReader(),
			clearConfirmMs: 15000,
			wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			onRefreshSkipped: () => {},
			onRefreshDecision: () => {},
			refreshObservationTimeoutMs: 2000,
			diagnosticTmux: opts.tmux,
			verifyPlaceholderRenderer: createPlaceholderRendererVerifier(),
			log: () => {},
			now: Date.now,
			promptDelayMs: 5000,
			onWakeSkipped: () => {},
			onScreenNotice: () => {},
			monotonicNow: () => performance.now(),
			wakeProbeMs: 1500,
			wakeQuietMs: 10_000,
			wakeMinIntervalMs: 60_000,
			wakeVerifyMs: 3000,
			phasePollMs: 100,
			phaseQuietMs: 1000,
			phaseDeadlineMs: 30_000,
			activity: () => ({ events: 0, lastAt: 0 }),
			onRefresh: () => {},
			onLimit: () => {},
			onLimitGaveUp: () => {},
			...opts,
			inspectSession:
				opts.inspectSession ??
				(opts.readSession
					? async (pid) => {
							const value = (await opts.readSession?.(pid)) ?? null;
							return { value, source: "session-file", reason: value ? "session-read" : "session-unreadable" };
						}
					: contextReader().inspectSession),
			inspectTranscript:
				opts.inspectTranscript ??
				(opts.readTranscript
					? async (session) => {
							const value = (await opts.readTranscript?.(session)) ?? null;
							return {
								value,
								source: "transcript-file",
								reason: value ? (value.tokens === null ? "usage-unknown" : "transcript-read") : "transcript-unreadable",
							};
						}
					: contextReader().inspectTranscript),
			// ...opts に limit: undefined が入っていても既定値になるよう、後ろに置く
			limit: opts.limit ?? DEFAULT_WORKER_LIMIT,
		};
		this.startedAt = this.o.now();
	}

	private st(name: string): SlotState {
		let s = this.state.get(name);
		if (!s) {
			s = {
				restarts: [],
				spawnedAt: null,
				waitingNotified: false,
				gaveUp: false,
				needsPrompt: false,
				devPromptAnswered: false,
				devSending: false,
				devWarned: new Set(),
				offlineSince: null,
				stuckTicks: 0,
				stuckNotified: false,
				lastRefreshAt: null,
				transitionSession: null,
				unknownSession: null,
				codexSince: new Map(),
				refreshing: false,
				wake: {
					reasons: new Map(),
					since: null,
					lastSentAt: null,
					sending: false,
					enterOnly: false,
					unknownNotified: false,
					defer: null,
				},
				promptPending: false,
				limited: false,
				limitMisses: 0,
				limitSince: null,
				limitResetText: null,
				limitAttempts: 0,
				limitNextAt: null,
				limitLastWakeAt: null,
				limitGaveUp: false,
			};
			this.state.set(name, s);
		}
		return s;
	}

	private sessionOf(t: Pick<SessionTarget, "tmuxSession">) {
		return t.tmuxSession ?? this.o.tmuxSession;
	}

	private target(name: string) {
		const t = this.o.targets().find((x) => x.name === name);
		return `${t ? this.sessionOf(t) : this.o.tmuxSession}:${windowName(name)}`;
	}

	private async windows(session: string): Promise<string[] | null> {
		const r = await this.o.tmux(["list-windows", "-t", session, "-F", "#{window_name}"]);
		return r.ok ? r.stdout.split("\n").filter(Boolean) : null; // null = tmux セッション自体が無い
	}

	async tick() {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.tickOnce();
		} finally {
			this.ticking = false;
		}
	}

	private async tickOnce() {
		const targets = this.o.targets();
		const bySession = new Map<string, string[] | null>();
		for (const session of new Set(targets.map((t) => this.sessionOf(t))))
			bySession.set(session, await this.windows(session));
		for (const t of targets) {
			if (t.startupError) {
				this.diagnoseExcluded(t, "startup-error");
				if (this.startupErrors.get(t.name) !== t.startupError) {
					this.o.log(`supervisor: ${t.startupError}`);
					this.o.notify(t.name, `🔴 ${t.startupError}`);
					this.startupErrors.set(t.name, t.startupError);
				}
				continue;
			}
			this.startupErrors.delete(t.name);
			const s = this.st(t.name);
			const wins = bySession.get(this.sessionOf(t)) ?? null;
			const exists = wins?.includes(windowName(t.name)) ?? false;
			if (!this.o.isLive(t.name)) this.diagnoseExcluded(t, "channel-offline");
			else if (!exists) this.diagnoseExcluded(t, "window-missing");
			// 窓が無い・channel が切れたなら、上限表示は残っていても「上限中」とは扱わない
			if (!(this.o.isLive(t.name) && exists)) this.clearLimit(s);
			// offline・窓なしで maybeWake に入らない tick でも、続いている見送りの通知を取りこぼさない
			if (t.wake) {
				this.dropDeferIfDead(s.wake);
				this.evalDefer(t.name, s.wake);
			}
			if (this.o.isLive(t.name)) {
				s.waitingNotified = false;
				s.offlineSince = null;
				s.devWarned.clear();
				if (exists) {
					await this.checkStuck(t.name, s);
					await this.checkLimit(t, s);
					await this.maybeRefresh(t);
					await this.maybeWake(t, exists);
				}
				continue;
			}
			if (exists) {
				s.offlineSince ??= this.o.now();
				if (!s.devPromptAnswered && !s.devSending && !s.devWarned.has("unexpected")) {
					if (await this.answerDevChannel(t, s)) continue;
				}
				// ウィンドウはあるのに channel が繋がってこない（フォルダの信頼・MCP の承認・ログイン待ちなど）。
				// engine 再起動後に引き継いだ窓は起動時刻が無いので、最初に未接続を見た時刻から数える
				const since = s.spawnedAt ?? s.offlineSince;
				if (this.o.now() - since > REGISTER_TIMEOUT_MS && !s.waitingNotified && !s.devWarned.has("unexpected")) {
					s.waitingNotified = true;
					if (!s.devWarned.has("send-error"))
						this.o.notify(
							t.name,
							`⚠️ セッションを起動しましたが engine に繋がっていません。\`tmux attach -t ${this.sessionOf(t)}\` で \`${windowName(t.name)}\` を開き、表示されている確認に答えてください。`,
						);
				}
				continue;
			}
			if (s.gaveUp) continue;
			s.restarts = s.restarts.filter((x) => this.o.now() - x < RESTART_WINDOW_MS);
			if (s.restarts.length >= MAX_RESTARTS) {
				s.gaveUp = true;
				this.o.notify(
					t.name,
					`🔴 セッションが短時間に ${MAX_RESTARTS} 回落ちたため、自動起動を止めました。原因を確認して \`dle restart ${t.name}\` で再開してください。`,
				);
				continue;
			}
			await this.spawn(t, wins !== null);
			// 同じセッションの次の起動は new-window にする
			if (wins === null) bySession.set(this.sessionOf(t), [windowName(t.name)]);
		}
		this.finishLimitTick(targets);
	}

	/**
	 * 開発用 channel の確認に答える。画面が既知の形で、窓名ではなく照合した pane ID に Enter を 1 回だけ送る。
	 * 想定外の文言ならキーを送らず、先頭を添えて人に知らせる。無関係な画面・取得失敗は何もしない（true を返すのは送ったときだけ）。
	 */
	private async answerDevChannel(t: SessionTarget, s: SlotState): Promise<boolean> {
		const pane = await this.devPane(t);
		if (!pane) return false;
		const screen = await this.o.tmux(["capture-pane", "-p", "-t", pane], { timeoutMs: 2000, maxBuffer: 65536 });
		if (!screen.ok) return false;
		const kind = classifyDevChannelScreen(screen.stdout);
		if (kind === "other") return false;
		if (kind === "unexpected") {
			if (!s.devWarned.has("unexpected")) {
				s.devWarned.add("unexpected");
				this.emitChannelNotice(t.name, { kind: "channel", reason: "unexpected", head: channelHead(screen.stdout) });
			}
			return false;
		}
		// 送る直前に同じ pane を撮り直し、同じ既知の確認のままかを確かめる。以後 Enter までは await を挟まない
		const again = await this.o.tmux(["capture-pane", "-p", "-t", pane], { timeoutMs: 2000, maxBuffer: 65536 });
		if (!again.ok || classifyDevChannelScreen(again.stdout) !== "known") return false;
		if (
			this.stopping ||
			this.o.isLive(t.name) ||
			s.devPromptAnswered ||
			s.devSending ||
			!this.o.targets().some((x) => x.name === t.name && x.cwd === t.cwd && this.sessionOf(x) === this.sessionOf(t))
		)
			return false;
		s.devSending = true;
		try {
			const sent = await this.o.tmux(["send-keys", "-t", pane, "Enter"], { timeoutMs: 2000 });
			if (!sent.ok) {
				s.devPromptAnswered = true; // 失敗後に Enter を繰り返さない。人に任せる
				if (!s.devWarned.has("send-error")) {
					s.devWarned.add("send-error");
					this.emitChannelNotice(t.name, { kind: "channel", reason: "send-error", head: channelHead(again.stdout) });
				}
				return false;
			}
			s.devPromptAnswered = true;
			this.o.log(`supervisor: ${t.name} の開発用 channel の確認に答えました`);
			return true;
		} finally {
			s.devSending = false;
		}
	}

	/** 対象の窓の pane を ID で特定する。1 つで、生きていて、入力を受け付ける状態のときだけ */
	private async devPane(t: SessionTarget): Promise<string | null> {
		const r = await this.o.tmux(
			[
				"display-message",
				"-p",
				"-t",
				this.target(t.name),
				"#{pane_id}\t#{pane_dead}\t#{pane_in_mode}\t#{pane_input_off}\t#{pane_synchronized}\t#{window_panes}",
			],
			{ timeoutMs: 2000, maxBuffer: 4096 },
		);
		if (!r.ok) return null;
		const f = r.stdout.trim().split("\t");
		if (f.length !== 6 || !/^%\d+$/.test(f[0] ?? "")) return null;
		return f.slice(1, 5).every((v) => v === "0") && f[5] === "1" ? (f[0] ?? null) : null;
	}

	private emitChannelNotice(name: string, notice: ScreenNotice) {
		try {
			this.o.onScreenNotice(name, notice);
		} catch {
			// 通知の失敗で監督を止めない
		}
	}

	private clearLimit(s: SlotState) {
		s.limited = false;
		s.limitMisses = 0;
		s.limitSince = null;
		s.limitResetText = null;
		s.limitAttempts = 0;
		s.limitNextAt = null;
		s.limitLastWakeAt = null;
		s.limitGaveUp = false;
		// 復帰後に古い要求が残って余計な起こしを送らない
		s.wake.reasons.delete(LIMIT_REASON);
	}

	/**
	 * 上限表示を読む。read-only（send-keys をしない）なので wake / refresh と衝突せず、それらの判定にも使わない。
	 * capture に失敗したら状態を変えない。
	 */
	private async checkLimit(t: SessionTarget, s: SlotState) {
		const name = t.name;
		const cfg = this.o.limit;
		if (!cfg.enabled) return;
		const pane = await this.capture(name);
		if (pane === null) return;
		const hit = detectLimit(pane, cfg);
		if (hit) {
			s.limitMisses = 0;
			if (!s.limited) {
				s.limited = true;
				s.limitSince = this.o.now();
				s.limitAttempts = 0;
				s.limitNextAt = this.o.now() + this.limitIntervalMs(0);
				s.limitLastWakeAt = null;
				s.limitGaveUp = false;
			}
			// 後から取れた復帰時刻で更新するだけで、再通知はしない
			if (hit.resetText !== null) s.limitResetText = hit.resetText;
			this.limitRetry(t, s);
			return;
		}
		if (!s.limited) return;
		// 起こした後は、入力のエコー（>）や応答（⎿）で上限の行が除外・範囲外になり得る。作業中の印が無いなら復帰とは数えない。
		// 数えると解除→古い行の再検出で新しいエピソードになり、通知と起こしが繰り返される
		// limitMisses は触らない（上限行が検出された tick だけが 0 に戻す）。ここで戻すと、短く動いて idle に戻った復帰済みの worker が解除されない
		// 次の起こし・あきらめの判断は上限行が見えない間も続ける（limitRetry を通さないと再試行もあきらめ通知も止まる）
		// 作業中の印は detectLimit と同じ末尾だけで見る（上のほうに残った古い表示で数え違えない）
		const tail = pane.split("\n").slice(-cfg.tailLines).join("\n");
		if (this.o.limit.wakeMaxAttempts > 0 && s.limitAttempts > 0 && !tail.includes(WORKING_MARK)) {
			this.limitRetry(t, s);
			return;
		}
		s.limitMisses += 1;
		if (s.limitMisses >= LIMIT_CLEAR_MISSES) this.clearLimit(s);
	}

	/** 次の起こしまでの待ち。attempts 回送った後は 2^attempts 倍（復帰時刻は使わない固定間隔の倍々） */
	private limitIntervalMs(attempts: number): number {
		return this.o.limit.wakeIntervalMinutes * 60_000 * 2 ** attempts;
	}

	/** 上限が続いている tick で、起こしの要求かあきらめを判断する。送信は maybeWake の判定を通ったときだけ */
	private limitRetry(t: SessionTarget, s: SlotState) {
		const max = this.o.limit.wakeMaxAttempts;
		if (!t.wake || max <= 0 || s.limitGaveUp) return;
		const now = this.o.now();
		if (s.limitAttempts >= max) {
			if (s.limitLastWakeAt !== null && now >= s.limitLastWakeAt + LIMIT_GIVE_UP_GRACE_MS) {
				s.limitGaveUp = true;
				// 通知は上限エピソードにつき1回。後からあきらめた slot は通知しない（dle restart --limited が全員を対象にする）
				if (!this.limitGaveUpNotified) this.limitGaveUpNow.push(t.name);
			}
			return;
		}
		if (s.limitNextAt !== null && now >= s.limitNextAt) this.requestWake(t.name, LIMIT_REASON);
	}

	/** 現在の targets() にあり startupError の無い名前（上限の数え方はこの集合だけを見る） */
	private currentNames(): Set<string> {
		return new Set(
			this.o
				.targets()
				.filter((t) => !t.startupError)
				.map((t) => t.name),
		);
	}

	private limitedEntries(current: Set<string>): LimitedEntry[] {
		const list: LimitedEntry[] = [];
		for (const [name, s] of this.state)
			if (s.limited && current.has(name))
				list.push({ name, since: s.limitSince ?? this.o.now(), resetText: s.limitResetText });
		return list;
	}

	/**
	 * tick の最後。対象から外れた slot（project_set_active で外れた・startupError）は this.state に残るので、
	 * ここで解除する。残すとエピソードが終わらず、以後の上限が通知されない。
	 */
	private finishLimitTick(targets: SessionTarget[]) {
		const current = new Set(targets.filter((t) => !t.startupError).map((t) => t.name));
		for (const [name, s] of this.state) if (!current.has(name)) this.clearLimit(s);
		const entries = this.limitedEntries(current);
		if (entries.length === 0) {
			this.limitNotified = false;
			this.limitGaveUpNotified = false;
			this.limitGaveUpNow = [];
			return;
		}
		if (this.limitGaveUpNow.length > 0) {
			const names = this.limitGaveUpNow;
			this.limitGaveUpNow = [];
			if (!this.limitGaveUpNotified) {
				this.limitGaveUpNotified = true;
				this.o.onLimitGaveUp({ names, attempts: this.o.limit.wakeMaxAttempts });
			}
		}
		if (this.limitNotified) return;
		this.limitNotified = true;
		this.o.onLimit(entries);
	}

	/** 上限中の worker の名前（現在の対象のみ） */
	limitedNames(): string[] {
		return this.limitedEntries(this.currentNames()).map((e) => e.name);
	}

	/**
	 * 上限で止まった worker（limited）または全員を、1件ずつ窓を閉じて起動し直させる。起動は次の巡回の spawn に任せる。
	 * 入力途中の slot は壊さないよう kill せず skipped で返す。台帳には触れない。
	 */
	async restartMany(
		mode: "limited" | "all",
		except: string[],
	): Promise<{ restarted: string[]; skipped: { name: string; reason: string }[] }> {
		const known = new Set(this.o.targets().map((t) => t.name));
		for (const n of except) if (!known.has(n)) throw new Error(`--except に存在しない名前があります: ${n}`);
		const names = (mode === "limited" ? this.limitedNames() : [...this.currentNames()]).filter(
			(n) => !except.includes(n),
		);
		const restarted: string[] = [];
		const skipped: { name: string; reason: string }[] = [];
		const busy = (name: string) => {
			const s = this.state.get(name);
			if (!s) return null;
			if (s.refreshing) return "文脈の整理中";
			if (s.wake.sending) return "起こしの送信中";
			if (s.promptPending) return "初期プロンプトの入力中";
			return null;
		};
		for (const name of names) {
			// 判定と kill の間に await が無いので、判定は kill 時点でも有効
			const why = busy(name);
			if (why) {
				skipped.push({ name, reason: why });
				continue;
			}
			await this.restart(name);
			restarted.push(name);
		}
		return { restarted, skipped };
	}

	private async checkStuck(name: string, s: SlotState) {
		const pane = await this.o.tmux(["capture-pane", "-p", "-t", this.target(name)]);
		const stuck = pane.ok && PERMISSION_PROMPTS.some((p) => pane.stdout.includes(p));
		if (!stuck) {
			s.stuckTicks = 0;
			s.stuckNotified = false;
			return;
		}
		s.stuckTicks += 1;
		// 一瞬の確認は人がその場で答えていることが多いので、2回続けて見えたら知らせる
		if (s.stuckTicks >= 2 && !s.stuckNotified) {
			s.stuckNotified = true;
			this.o.notify(
				name,
				`⏸ 許可の確認で止まっています。\`tmux attach -t ${this.target(name).split(":")[0]}\` で \`${windowName(name)}\` を開いて答えてください。`,
			);
		}
	}

	private async spawn(t: SessionTarget, sessionExists: boolean) {
		const s = this.st(t.name);
		const session = this.sessionOf(t);
		// -t は「セッション名:」にする。「dle」だけだと tmux が窓名の前方一致で dle-concierge を指し、
		// その番号に作ろうとして「index 0 in use」で失敗するため
		const args = sessionExists
			? ["new-window", "-d", "-t", `${session}:`, "-n", windowName(t.name), "-c", t.cwd, t.command]
			: ["new-session", "-d", "-s", session, "-n", windowName(t.name), "-c", t.cwd, t.command];
		const r = await this.o.tmux(args);
		s.restarts.push(this.o.now());
		if (!r.ok) {
			this.o.log(`supervisor: ${t.name} の起動に失敗しました: ${(r.stderr ?? "").trim().slice(0, 300)}`);
			return;
		}
		s.spawnedAt = this.o.now();
		s.waitingNotified = false;
		s.devPromptAnswered = false;
		s.devWarned.clear();
		s.offlineSince = null;
		s.needsPrompt = Boolean(t.initialPrompt);
		this.o.log(`supervisor: ${t.name} を起動しました（tmux ${session}:${windowName(t.name)}）`);
	}

	/** channel が繋がったときに呼ぶ。engine が起動したセッションなら最初のプロンプトを入れる。 */
	async onRegistered(name: string) {
		const t = this.o.targets().find((x) => x.name === name);
		if (!t) return;
		const s = this.st(name);
		if (!s.needsPrompt || !t.initialPrompt) {
			// engine 再起動後に生きている worker が戻った場合。/clear 後の再接続は maybeRefresh が自前で入れるので除く。
			// 即 wakeTick はしない（再接続の直後は入力欄が落ち着いていないことがあるため、次の 30 秒 tick に任せる）
			if (!s.needsPrompt && !s.refreshing) this.requestWake(name, "reconnect");
			return;
		}
		s.needsPrompt = false;
		// 初期プロンプトが issue-loop そのものなので、溜まっている起こしは不要。待っている間に走る wakeTick を止めるため先に立てる
		s.promptPending = true;
		s.wake.defer = null;
		s.wake.reasons.clear();
		s.wake.since = null;
		s.wake.enterOnly = false;
		try {
			await new Promise((r) => setTimeout(r, this.o.promptDelayMs));
			const typed = await this.o.tmux(["send-keys", "-t", this.target(name), "-l", t.initialPrompt]);
			const enter = await this.o.tmux(["send-keys", "-t", this.target(name), "Enter"]);
			if (typed.ok && enter.ok && t.initialPrompt === WAKE_PROMPT)
				this.wakeObserver?.({ project: name, causes: ["initial"], decisions: [] });
			this.o.log(`supervisor: ${name} に「${t.initialPrompt}」を入力しました`);
		} finally {
			s.promptPending = false;
		}
	}

	/** 起こしの要求を積む（wake が付いていない target は無視）。送るのは maybeWake の判定が通ったときだけ。 */
	requestWake(name: string, reason: string, request?: PeriodicWake | WakeEvent) {
		if (!this.o.targets().some((x) => x.name === name && x.wake && !x.startupError)) return;
		const w = this.st(name).wake;
		if (request && "isCurrent" in request) {
			w.periodic = request;
			return;
		}
		w.reasons.set(reason, request ?? {});
		if (w.reasons.size > WAKE_MAX_REASONS) {
			const first = w.reasons.keys().next().value;
			if (first !== undefined) w.reasons.delete(first);
		}
		w.since ??= this.o.now();
	}

	/** Codex 終了の起床要求を積む（対象ごとに 1 件。置き換える）。送るのは maybeWake の判定が通ったときだけ */
	requestCodexWake(name: string, request: CodexWake) {
		if (!this.o.targets().some((x) => x.name === name && x.wake && !x.startupError)) return;
		this.st(name).wake.codex = request;
	}

	cancelCodexWake(name: string) {
		const w = this.state.get(name)?.wake;
		if (w) w.codex = undefined;
	}

	/**
	 * Codex 終了の起床専用の入口。対象 1 件の窓確認と maybeWake だけを行い、他の worker の通常巡回や
	 * 長い整理の全体ロックを待たない。同じ worker との競合は maybeWake の w.sending が防ぐ。
	 */
	async wakeTarget(name: string) {
		const t = this.o.targets().find((x) => x.name === name && x.wake && !x.startupError);
		if (!t) return;
		const wins = await this.windows(this.sessionOf(t));
		await this.maybeWake(t, wins?.includes(windowName(t.name)) ?? false);
	}

	observeWake(observer: (send: WakeSend) => unknown) {
		this.wakeObserver = observer;
	}

	cancelPeriodicWake(name: string) {
		const w = this.state.get(name)?.wake;
		if (!w?.periodic) return;
		w.periodic = undefined;
		if (w.enterOnly && !w.reasons.size)
			this.o.onWakeSkipped(name, "無効になった定期起床の入力が残っています（確認してください）");
	}

	reconcileQueuedWake(name: string, numbers: string[]) {
		const events = this.state.get(name)?.wake.reasons;
		if (!events) return;
		for (const [reason, event] of events) {
			if (!event.queued) continue;
			const remaining = event.queued.filter((n) => numbers.includes(n));
			if (!remaining.length) events.delete(reason);
			else if (remaining.length !== event.queued.length) events.set(reason, { ...event, queued: remaining });
		}
	}

	private currentCodex(w: WakeState) {
		if (w.codex && !w.codex.isCurrent()) w.codex = undefined;
		return w.codex;
	}

	private currentPeriodic(name: string, w: WakeState) {
		if (w.periodic && !w.periodic.isCurrent()) {
			w.periodic = undefined;
			if (w.enterOnly && !w.reasons.size)
				this.o.onWakeSkipped(name, "期限切れの定期起床の入力が残っています（確認してください）");
		}
		return w.periodic;
	}

	/**
	 * 起こし専用の入口。spawn・checkStuck を通さないのは、初回 tick（15 秒遅延）より前に呼ばれても
	 * 再接続前の worker を二重起動しないため。通常 tick の最中は何もしない（tick も maybeWake を呼ぶ）。
	 */
	async wakeTick() {
		if (this.ticking || this.waking) return;
		this.waking = true;
		try {
			const targets = this.o.targets().filter((t) => t.wake && !t.startupError);
			const bySession = new Map<string, string[] | null>();
			for (const session of new Set(targets.map((t) => this.sessionOf(t))))
				bySession.set(session, await this.windows(session));
			for (const t of targets) {
				const exists = bySession.get(this.sessionOf(t))?.includes(windowName(t.name)) ?? false;
				await this.maybeWake(t, exists);
			}
		} finally {
			this.waking = false;
		}
	}

	private async capture(name: string, tmux: Tmux = this.o.tmux): Promise<string | null> {
		const r = await tmux(["capture-pane", "-p", "-t", this.target(name)]);
		return r.ok ? r.stdout : null;
	}

	/** 属性なしの入力欄に文字があるときだけ属性付きで撮り直す（空欄の画面では capture の回数を増やさない） */
	private async ghostOnly(name: string, plain: string | null): Promise<string | null> {
		if (plain === null || emptyPrompt(plain) || !inputText(plain)) return null;
		const r = await this.o.tmux(["capture-pane", "-p", "-e", "-t", this.target(name)]);
		return r.ok ? r.stdout : null;
	}

	/** 画面だけで見られる条件（作業中・確認画面・入力欄）。送信直前の再確認でも使う */
	private screenOk(pane: string | null, typed: string | undefined, styled?: string | null): boolean {
		return (
			pane !== null &&
			!pane.includes(WORKING_MARK) &&
			![...PERMISSION_PROMPTS, DEV_CHANNEL_PROMPT].some((p) => pane.includes(p)) &&
			(typed === undefined
				? emptyPrompt(pane) || (styled ? ghostOnlyPrompt(styled, pane) : false)
				: inputText(pane) === typed)
		);
	}

	/** pending があり idle と確認できたときだけ WAKE_PROMPT を入力欄に送る。曖昧なら送らず次の機会へ。 */
	private async maybeWake(t: SessionTarget, exists: boolean) {
		if (!t.wake) return;
		const s = this.st(t.name);
		const w = s.wake;
		// 最初の await より前に同期的に check-and-set する（判定中の await で別の maybeWake が割り込んでも二重に送らない）
		const pending = this.currentPeriodic(t.name, w);
		const queued = [...w.reasons.values()].filter((event) => event.deferred);
		const codex = this.currentCodex(w);
		const deferred = (reason: WakeDetail) => {
			pending?.deferred(reason);
			codex?.deferred(reason);
			for (const event of queued) event.deferred?.(reason);
		};
		if (w.sending) return deferred("in-flight");
		if (!w.reasons.size && !pending && !codex) {
			this.dropDeferIfDead(w);
			return;
		}
		// 上限中は limit の起こし以外では送らない（他の理由が再試行の回数を食わず、あきらめ後は何も送らない）。理由は積んだまま。
		// 同期の早期 return で、sending を立てる前なので finally の解放には影響しない
		if (
			this.o.limit.wakeMaxAttempts > 0 &&
			s.limited &&
			!w.reasons.has(LIMIT_REASON) &&
			(!w.enterOnly || !w.reasons.size)
		) {
			deferred("limit");
			await this.trackDefer(t, w, "limit", undefined, null, codex?.isCurrent);
			return;
		}
		w.sending = true;
		let detail: WakeDetail = "send-error";
		let sent = false;
		// 通知用の表示（入力欄の状態）の元。送信の許可には使わない
		let viewPlain: string | null | undefined;
		let viewStyled: string | null = null;
		try {
			const now = this.o.now();
			// 最小間隔は成功した送信どうしだけに効かせる。失敗は lastSentAt を更新しないので再試行を止めない
			if (!w.enterOnly && w.lastSentAt !== null && now - w.lastSentAt < this.o.wakeMinIntervalMs) {
				detail = "min-interval";
				return;
			}
			const blocked = () =>
				!exists ||
				!this.o.isLive(t.name) ||
				s.refreshing ||
				this.phaseArmed.has(t.name) ||
				s.needsPrompt ||
				s.promptPending;
			if (blocked()) {
				detail = !exists || !this.o.isLive(t.name) ? "offline" : "refresh";
				return;
			}
			const first = await this.capture(t.name);
			await this.o.wait(this.o.wakeProbeMs);
			const second = await this.capture(t.name);
			const styled = first !== null && first === second ? await this.ghostOnly(t.name, second) : null;
			viewPlain = second;
			viewStyled = styled;
			const ghost = styled !== null && second !== null && ghostOnlyPrompt(styled, second);
			// 候補が出ているだけなら前に打ったコマンドは残っていない。Enter だけではなく打ち直す
			if (w.enterOnly && ghost) w.enterOnly = false;
			const typed = w.enterOnly ? WAKE_PROMPT : undefined;
			// Enter の再送で、入力欄が WAKE_PROMPT 以外なら人の入力とみなして諦める（送らない）
			if (w.enterOnly && second !== null && inputText(second) !== WAKE_PROMPT) {
				w.enterOnly = false;
				detail = "input";
				return;
			}
			const current = await this.session(t.name);
			const transcript = current ? await this.o.readTranscript(current.session) : null;
			const verdict = wakeReadiness({
				panes: first !== null && second !== null ? [first, second] : null,
				session: current?.session ?? null,
				cwd: t.cwd,
				transcript,
				now: this.o.now(),
				quietMs: this.o.wakeQuietMs,
				typed,
				styled,
			});
			if (verdict.why.startsWith("unknown")) {
				if (!w.unknownNotified) {
					w.unknownNotified = true;
					this.o.onWakeSkipped(t.name, "待機を判定できないため起こしを見送り中");
				}
			} else w.unknownNotified = false;
			if (!verdict.ready) {
				detail = verdict.detail ?? "busy";
				return;
			}
			// 判定と送信の間に人が入力・作業開始、または初期プロンプト・/clear が始まった場合に備えて撮り直す
			const last = await this.capture(t.name);
			const lastStyled = await this.ghostOnly(t.name, last);
			viewPlain = last;
			viewStyled = lastStyled;
			if (!this.screenOk(last, typed, lastStyled)) {
				if (last === null) detail = "capture-failed";
				else if (last.includes(WORKING_MARK)) detail = "busy";
				else if ([...PERMISSION_PROMPTS, DEV_CHANNEL_PROMPT].some((p) => last.includes(p))) detail = "permission";
				else detail = "input";
				return;
			}
			const periodic = this.currentPeriodic(t.name, w);
			if (
				blocked() ||
				!this.o
					.targets()
					.some(
						(x) =>
							x.name === t.name &&
							x.wake &&
							!x.startupError &&
							x.cwd === t.cwd &&
							this.sessionOf(x) === this.sessionOf(t),
					) ||
				(!w.reasons.size && !periodic && !this.currentCodex(w))
			)
				return;
			if (
				this.o.limit.wakeMaxAttempts > 0 &&
				s.limited &&
				!w.reasons.has(LIMIT_REASON) &&
				(!w.enterOnly || !w.reasons.size)
			) {
				detail = "limit";
				return;
			}
			const captured = [...w.reasons];
			const destination = `${this.sessionOf(t)}:${windowName(t.name)}`;
			periodic?.beforeInput();
			if (!w.enterOnly) {
				const typedOk = await this.o.tmux(["send-keys", "-t", destination, "-l", WAKE_PROMPT]);
				if (!typedOk.ok) return;
			}
			const enter = await this.o.tmux(["send-keys", "-t", destination, "Enter"]);
			if (!enter.ok) {
				// 入力欄にコマンドが残っている。次は -l を送らず Enter だけ再送する
				w.enterOnly = true;
				if (periodic && w.periodic !== periodic && !w.reasons.size)
					this.o.onWakeSkipped(t.name, "無効になった定期起床の入力が残っています（確認してください）");
				return;
			}
			for (const [reason, event] of captured) if (w.reasons.get(reason) === event) w.reasons.delete(reason);
			if (!w.reasons.size) w.since = null;
			if (w.periodic === periodic) w.periodic = undefined;
			const sentCodex = this.currentCodex(w);
			w.codex = undefined;
			w.enterOnly = false;
			w.lastSentAt = this.o.now();
			sent = true;
			if (this.o.limit.wakeMaxAttempts > 0 && s.limited) {
				// 実際に上限中の worker に入力した1回。次の待ちは倍
				s.limitAttempts += 1;
				s.limitLastWakeAt = w.lastSentAt;
				s.limitNextAt = w.lastSentAt + this.limitIntervalMs(s.limitAttempts);
			}
			this.o.log(`supervisor: ${t.name} を起こしました`);
			const causes = captured.map(([reason]) => {
				if (reason.startsWith("回答 ")) return "answer";
				if (reason.startsWith("queued ")) return "queued";
				if ([LIMIT_REASON, "outbox", "dispatch", "reconnect", "phase-refresh-skipped"].includes(reason)) return reason;
				return "event";
			});
			if (periodic) causes.push("periodic");
			const decisions = captured.flatMap(([, event]) => (event.decisionId ? [event.decisionId] : []));
			if (periodic) decisions.push(periodic.decisionId);
			if (sentCodex) causes.push("codex");
			const sendId = this.wakeObserver?.({
				project: t.name,
				causes: [...new Set(causes)],
				decisions: [...new Set(decisions)],
			});
			if (sentCodex) sentCodex.sent(typeof sendId === "string" ? sendId : undefined);
			await this.verifyWake(t);
		} finally {
			w.sending = false;
			if (sent) w.defer = null;
			else {
				deferred(detail);
				await this.trackDefer(t, w, detail, viewPlain, viewStyled, codex?.isCurrent);
			}
		}
	}

	/** 起こしの要求がまだ生きているか（通常理由・有効な周期票・有効な Codex 要求） */
	private deferAlive(w: WakeState): boolean {
		return (
			w.reasons.size > 0 ||
			(w.periodic?.isCurrent() ?? false) ||
			(w.codex?.isCurrent() ?? false) ||
			(w.defer?.codexCurrent?.() ?? false)
		);
	}

	private dropDeferIfDead(w: WakeState) {
		if (w.defer && !this.deferAlive(w)) w.defer = null;
	}

	/**
	 * 入力欄の表示用の状態。ghost/real は属性付き capture が plain と照合できたときだけ。
	 * capture を足すのは 15 分を過ぎた見送りだけ（それより前は通知しないので撮らない）
	 */
	private async viewFor(
		name: string,
		plain: string | null,
		styled: string | null,
		mayCapture: boolean,
	): Promise<PromptView> {
		const unknown: PromptView = { kind: "unknown", head: "" };
		if (plain === null) return unknown;
		const text = emptyPrompt(plain) ? "" : inputText(plain);
		if (text === null) return unknown;
		if (text === "") return { kind: "empty", head: "" };
		const attributed = styled ?? (mayCapture ? await this.ghostOnly(name, plain) : null);
		if (attributed === null) return unknown;
		const kind = classifyPrompt(attributed, plain);
		return kind === "unknown" ? unknown : { kind, head: safeHead(text) };
	}

	/** 見送りを記録し、続いていれば通知の要否を判断する。診断の失敗は起こしの結果に影響させない */
	private async trackDefer(
		t: SessionTarget,
		w: WakeState,
		detail: WakeDetail,
		plain: string | null | undefined,
		styled: string | null,
		codexCurrent?: () => boolean,
	) {
		if (detail === "in-flight") return;
		try {
			const nowMs = this.o.monotonicNow();
			w.defer ??= {
				sinceMs: nowMs,
				lastDetail: detail,
				lastView: { kind: "unknown", head: "" },
				lastNotice: null,
			};
			const run = w.defer;
			run.lastDetail = detail;
			if (codexCurrent) run.codexCurrent = codexCurrent;
			if (plain !== undefined)
				run.lastView = await this.viewFor(t.name, plain, styled, nowMs - run.sinceMs >= DEFER_NOTICE_AFTER_MS);
			this.evalDefer(t.name, w);
		} catch {
			// 診断だけの失敗。起こしの再試行や間隔は変えない
		}
	}

	private evalDefer(name: string, w: WakeState) {
		const run = w.defer;
		if (!run) return;
		const nowMs = this.o.monotonicNow();
		if (!deferNoticeDue({ nowMs, sinceMs: run.sinceMs, last: run.lastNotice, view: run.lastView })) return;
		run.lastNotice = { atMs: nowMs, view: run.lastView };
		try {
			this.o.onScreenNotice(name, {
				kind: "wake",
				detail: run.lastDetail,
				elapsedMinutes: Math.floor((nowMs - run.sinceMs) / 60000),
				view: run.lastView,
			});
		} catch {
			// 通知の失敗で監督を止めない（枠は消費済みなので毎 tick 再投稿もしない）
		}
	}

	/** 送信後、入力欄に残ったままなら Enter を 1 回だけ足す。それでも残れば人が見るべき状態として journal に残す */
	private async verifyWake(t: SessionTarget) {
		// 候補（淡色）として出ているだけの WAKE_PROMPT は残った入力ではない
		const stuck = async (pane: string | null) => {
			if (pane === null || pane.includes(WORKING_MARK) || inputText(pane) !== WAKE_PROMPT) return false;
			const styled = await this.ghostOnly(t.name, pane);
			return !(styled !== null && ghostOnlyPrompt(styled, pane));
		};
		await this.o.wait(this.o.wakeVerifyMs);
		if (!this.o.targets().some((x) => x.name === t.name && x.cwd === t.cwd && this.sessionOf(x) === this.sessionOf(t)))
			return;
		if (!(await stuck(await this.capture(t.name)))) return;
		await this.o.tmux(["send-keys", "-t", this.target(t.name), "Enter"]);
		await this.o.wait(this.o.wakeVerifyMs);
		if (await stuck(await this.capture(t.name)))
			this.o.onWakeSkipped(t.name, "起こしのコマンドが入力欄に残っています（確認してください）");
	}

	private async session(
		name: string,
		diagnostic?: RefreshDecision,
		tmux?: Tmux,
	): Promise<{ pid: string; session: ClaudeSession } | null> {
		const r = await (tmux ?? (diagnostic ? this.o.diagnosticTmux : this.o.tmux))([
			"display-message",
			"-p",
			"-t",
			this.target(name),
			"#{pane_pid}",
		]);
		if (!r.ok || !/^\d+$/.test(r.stdout.trim())) return null;
		const pid = r.stdout.trim();
		const inspected = diagnostic ? await this.o.inspectSession(pid) : null;
		if (diagnostic && inspected) diagnostic.readReasons = [inspected.reason];
		const session = inspected ? inspected.value : await this.o.readSession(pid);
		return session ? { pid, session } : null;
	}

	private async codexBusy(r: RefreshTarget, s: SlotState): Promise<boolean> {
		const result = await this.o.tmux(["list-panes", "-a", "-F", "#{window_name}\t#{pane_current_path}\t#{window_id}"]);
		if (!result.ok) return true;
		const seen = new Set<string>();
		let busy = false;
		for (const line of result.stdout.split("\n").filter(Boolean)) {
			const [name, cwd, id] = line.split("\t");
			if (!name || !cwd || !id) return true;
			if (
				!/^codex-(spec|impl)-/.test(name) ||
				!(withinDirectory(r.cwd, cwd) || (r.worktreeRoot && withinDirectory(r.worktreeRoot, cwd)))
			)
				continue;
			const key = `${id}:${cwd}`;
			seen.add(key);
			const since = s.codexSince.get(key) ?? this.o.now();
			s.codexSince.set(key, since);
			if (this.o.now() - since < r.codexIgnoreAfterMinutes * 60000) busy = true;
		}
		for (const key of s.codexSince.keys()) if (!seen.has(key)) s.codexSince.delete(key);
		return busy;
	}

	private async confirmClear(
		name: string,
		pid: string,
		oldSession: string,
		before: string,
		pin?: RefreshPanePin,
	): Promise<ClaudeSession | null> {
		// 時刻注入が固定でも必ず上限内で終わるよう、試行回数でポーリングする。
		const attempts = Math.ceil(this.o.clearConfirmMs / 1000);
		for (let i = 0; i <= attempts; i++) {
			if (i > 0) await this.o.wait(Math.min(1000, this.o.clearConfirmMs - (i - 1) * 1000));
			if (pin && !(await pin.stillCurrent())) return null;
			const session = await this.o.readSession(pid);
			if (session && session.sessionId !== oldSession) return session;
			if (!session) {
				const pane = await this.o.tmux(["capture-pane", "-p", "-t", pin?.paneId ?? this.target(name)]);
				// 同じ空プロンプトを再観測しただけでは、会話が消えた証拠にしない。
				if (
					pane.ok &&
					pane.stdout !== before &&
					emptyPrompt(pane.stdout) &&
					pane.stdout.split("\n").every((line) => !line.trim() || /^\s*❯\s*$/.test(line))
				)
					return { sessionId: "", cwd: "", status: "idle", updatedAt: this.o.now() };
			}
		}
		return null;
	}

	private contextUnknown(t: SessionTarget, s: SlotState, sessionId: string) {
		if (s.transitionSession !== null || s.unknownSession === sessionId) return;
		s.unknownSession = sessionId;
		this.o.onRefreshSkipped(t.name, "文脈量が読めないため自動の整理を見送り中");
	}

	private emptyObservation(t: SessionTarget, at: number): RefreshDecision {
		return {
			project: t.name,
			session: null,
			at,
			tokens: null,
			source: "unknown",
			remainingPercent: null,
			overThreshold: null,
			primaryReason: "decision-unknown",
			blockers: [],
			notObserved: ["screen", "session", "transcript", "codex"],
		};
	}

	private diagnoseExcluded(t: SessionTarget, reason: RefreshReason) {
		if (!this.diagnosticsEnabled) return;
		const at = this.o.now();
		const last = this.observationLastAt.get(t.name);
		if (last !== undefined && at - last < OBSERVATION_MIN_INTERVAL_MS) return;
		this.observationLastAt.set(t.name, at);
		try {
			this.o.onRefreshDecision({ ...this.emptyObservation(t, at), primaryReason: reason, blockers: [reason] });
		} catch {
			/* 診断先の障害で既存の起動・整理を止めない */
		}
	}

	/** codexSince は読むだけ。診断から起点を追加・削除すると通常idleの120分が変わってしまう。 */
	private async observeCodex(r: RefreshTarget, s: SlotState, d: RefreshDecision, tmux: Tmux) {
		const result = await tmux(["list-panes", "-a", "-F", "#{window_name}\t#{pane_current_path}\t#{window_id}"]);
		if (!result.ok) {
			d.blockers.push("codex-unknown");
			return;
		}
		d.notObserved = d.notObserved.filter((key) => key !== "codex");
		for (const line of result.stdout.split("\n").filter(Boolean)) {
			const [name, cwd, id] = line.split("\t");
			if (!name || !cwd || !id) {
				d.blockers.push("codex-unknown");
				continue;
			}
			if (
				!/^codex-(spec|impl)-/.test(name) ||
				!(withinDirectory(r.cwd, cwd) || (r.worktreeRoot && withinDirectory(r.worktreeRoot, cwd)))
			)
				continue;
			const since = s.codexSince.get(`${id}:${cwd}`);
			if (since === undefined) d.notObserved.push("codex-age");
			else if (d.at - since < r.codexIgnoreAfterMinutes * 60000) d.blockers.push("codex-busy");
		}
	}

	private inspectIdlePrompt(
		t: SessionTarget,
		target: string,
		plain: string,
		tmux: Tmux,
		signal?: AbortSignal,
	): IdlePrompt | Promise<IdlePrompt> {
		const prompt = inspectPrompt(plain);
		// refresh を持つ起動済み target のうち、窓口以外は harness worker だけ。
		if (
			prompt.state === "empty" ||
			!t.refresh ||
			t.startupError ||
			t.name === "concierge" ||
			plain.includes(DEV_CHANNEL_PROMPT) ||
			!mayHavePlaceholder(plain)
		)
			return { prompt };
		return capturePlaceholderEvidence(tmux, target, plain, this.o.verifyPlaceholderRenderer, { signal }).then(
			(captured) => {
				if (captured.kind === "unknown") return { prompt: { state: "unknown", reason: captured.reason } };
				const inspected = inspectPrompt(plain, captured.evidence);
				return inspected.state === "ghost-only"
					? { prompt: inspected, placeholder: captured.evidence }
					: { prompt: inspected };
			},
		);
	}

	private async observeRefresh(t: SessionTarget, s: SlotState, d: RefreshDecision, signal: AbortSignal) {
		const r = t.refresh;
		if (!r) return d;
		const idleMs = r.idleSeconds * 1000;
		const a = this.o.activity(t.name);
		if (s.refreshing) d.blockers.push("refreshing");
		if (s.wake.sending) d.blockers.push("wake-sending");
		if (this.o.limit.wakeMaxAttempts > 0 && s.limited) d.blockers.push("limited");
		if (d.at - this.startedAt < idleMs) d.blockers.push("startup-grace");
		if (s.lastRefreshAt !== null && d.at - s.lastRefreshAt < r.cooldownMinutes * 60000) d.blockers.push("cooldown");
		if (d.at - a.lastAt < idleMs) d.blockers.push("activity-recent");
		// 画面がbusyでも量の読取は続ける。いずれの結果も実clearの許可には流用しない。
		const tmux: Tmux = (args, options) =>
			this.o.diagnosticTmux(args, { ...options, signal: options?.signal ?? signal });
		const target = this.target(t.name);
		const pane = await tmux(["capture-pane", "-p", "-t", target]);
		if (signal.aborted) return d;
		const screen = pane.ok ? screenContext(pane.stdout) : { tokens: null, left: null };
		let placeholder: StyledPromptEvidence | undefined;
		if (!pane.ok) d.blockers.push("capture-unknown");
		else {
			d.notObserved = d.notObserved.filter((key) => key !== "screen");
			if (pane.stdout.includes(WORKING_MARK)) d.blockers.push("screen-working");
			if (PERMISSION_PROMPTS.some((p) => pane.stdout.includes(p))) d.blockers.push("permission-prompt");
			const observed = await this.inspectIdlePrompt(t, target, pane.stdout, tmux, signal);
			const { prompt } = observed;
			placeholder = observed.placeholder;
			d.promptState = prompt.state;
			d.promptReason = prompt.reason;
			if (prompt.state !== "empty" && prompt.state !== "ghost-only") d.blockers.push("input-not-empty");
		}
		if (signal.aborted) return d;
		const current = await this.session(t.name, d, tmux);
		if (signal.aborted) return d;
		if (placeholder && current?.pid !== placeholder.pane.pid) {
			d.promptState = "unknown";
			d.promptReason = "unstable";
			d.blockers.push("input-not-empty");
		}
		let transcript: TranscriptContext | null = null;
		if (!current) d.blockers.push("session-unknown");
		else {
			d.session = current.session.sessionId;
			d.notObserved = d.notObserved.filter((key) => key !== "session");
			if (current.session.status !== "idle") d.blockers.push("session-busy");
			if (path.resolve(current.session.cwd) !== path.resolve(r.cwd)) d.blockers.push("cwd-mismatch");
			else {
				const inspected = await this.o.inspectTranscript(current.session);
				transcript = inspected.value;
				d.readReasons?.push(inspected.reason);
				if (!transcript) d.blockers.push("transcript-unknown");
				else {
					d.notObserved = d.notObserved.filter((key) => key !== "transcript");
					if (d.at - transcript.mtimeMs < idleMs) d.blockers.push("transcript-recent");
					if (d.at - transcript.subagentMtimeMs < idleMs) d.blockers.push("subagent-recent");
					if (
						s.transitionSession !== null &&
						(!s.transitionSession || s.transitionSession === current.session.sessionId) &&
						transcript.tokens === null
					)
						d.blockers.push("transition-unknown");
				}
			}
		}
		// PID/session/cwdが不明なら画面量を別sessionに帰属させない。
		if (current && path.resolve(current.session.cwd) === path.resolve(r.cwd))
			Object.assign(d, pressure(r, transcript?.tokens ?? null, screen.tokens, screen.left, a.events));
		if (r.waitForCodex && !signal.aborted) await this.observeCodex(r, s, d, tmux);
		else d.notObserved = d.notObserved.filter((key) => key !== "codex");
		d.blockers = [...new Set(d.blockers)];
		d.notObserved = [...new Set(d.notObserved)];
		return d;
	}

	private beginRefreshObservation(t: SessionTarget, s: SlotState) {
		if (!this.diagnosticsEnabled) return null;
		if (!t.refresh) {
			this.diagnoseExcluded(t, "refresh-disabled");
			return null;
		}
		const at = this.o.now();
		const last = this.observationLastAt.get(t.name);
		if (this.observing.has(t.name) || (last !== undefined && at - last < OBSERVATION_MIN_INTERVAL_MS)) return null;
		this.observationLastAt.set(t.name, at);
		this.observing.add(t.name);
		let finish = (_reason: RefreshReason, _result?: boolean, _context?: RefreshDecisionContext) => {};
		const completed = new Promise<{ reason: RefreshReason; result?: boolean; context?: RefreshDecisionContext }>(
			(resolve) => {
				finish = (reason, result, context) => resolve({ reason, result, context });
			},
		);
		const unknown = this.emptyObservation(t, at);
		const snapshot = { ...s, wake: { ...s.wake }, codexSince: new Map(s.codexSince) };
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<RefreshDecision>((resolve) => {
			timer = setTimeout(() => {
				resolve(unknown);
				controller.abort();
			}, this.o.refreshObservationTimeoutMs);
		});
		const observation = this.observeRefresh(t, snapshot, this.emptyObservation(t, at), controller.signal)
			.catch(() => unknown)
			.finally(() => this.observing.delete(t.name));
		const job = Promise.all([Promise.race([observation, timeout]).finally(() => clearTimeout(timer)), completed])
			.then(([d, actual]) => {
				if (actual.context) {
					if (actual.context.session !== undefined && d.session !== actual.context.session) {
						// 独立観測がclear後の別sessionへ進んでいたら、その量と阻害理由を旧sessionへ混ぜない。
						Object.assign(d, { tokens: null, source: "unknown", remainingPercent: null, overThreshold: null });
						d.blockers = [];
						d.readReasons = [];
						delete d.promptState;
						delete d.promptReason;
						d.notObserved.push("observation-session-changed");
					}
					if (actual.context.session !== undefined) d.session = actual.context.session;
					if (actual.context.prompt) {
						d.promptState = actual.context.prompt.state;
						d.promptReason = actual.context.prompt.reason;
					}
					if (actual.context.pressure) {
						Object.assign(d, actual.context.pressure);
						d.notObserved = d.notObserved.filter((key) => !["session", "screen", "transcript"].includes(key));
					}
				}
				d.primaryReason = actual.reason;
				if (actual.result !== undefined) d.result = actual.result;
				if (actual.reason !== "below-threshold" && !actual.reason.startsWith("refresh-"))
					d.blockers = [...new Set([actual.reason, ...d.blockers])];
				this.o.onRefreshDecision(d);
			})
			.catch(() => {})
			.finally(() => this.diagnosticJobs.delete(job));
		this.diagnosticJobs.add(job);
		return finish;
	}

	/** shutdownでは上限付きの観測と結果の組だけを待つ。timeout後の未完了I/Oを待ち続けない。 */
	async flushRefreshDiagnostics() {
		let timer: ReturnType<typeof setTimeout>;
		await Promise.race([
			Promise.all([...this.diagnosticJobs]),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, this.o.refreshObservationTimeoutMs);
			}),
		]).finally(() => clearTimeout(timer));
	}

	/** cron の空振りを避けるため、engine が待機と clear の成功を確認してから再開する。 */
	private async maybeRefresh(t: SessionTarget) {
		const s = this.st(t.name);
		const finish = this.beginRefreshObservation(t, s);
		let primary: RefreshReason = "decision-unknown";
		let outcome: boolean | undefined;
		let detail: RefreshDecisionContext | undefined;
		const skip = (reason: RefreshReason) => {
			primary = reason;
		};
		try {
			const r = t.refresh;
			if (!r) return skip("refresh-disabled");
			const now = this.o.now();
			const idleMs = r.idleSeconds * 1000;
			if (s.refreshing || this.phaseArmed.has(t.name)) return skip("refreshing");
			if (s.wake.sending) return skip("wake-sending");
			// 上限中に /clear すると上限の行が画面から消え、解除と誤認して通知が増える。上限中は整理しても進まない
			if (this.o.limit.wakeMaxAttempts > 0 && s.limited) return skip("limited");
			if (now - this.startedAt < idleMs) return skip("startup-grace");
			if (s.lastRefreshAt !== null && now - s.lastRefreshAt < r.cooldownMinutes * 60000) return skip("cooldown");
			const a = this.o.activity(t.name);
			if (now - a.lastAt < idleMs) return skip("activity-recent");
			const target = this.target(t.name);
			const pane = await this.o.tmux(["capture-pane", "-p", "-t", target]);
			if (!pane.ok) return skip("capture-unknown");
			if (pane.stdout.includes(WORKING_MARK)) return skip("screen-working");
			if (PERMISSION_PROMPTS.some((p) => pane.stdout.includes(p))) return skip("permission-prompt");
			const initial = this.inspectIdlePrompt(t, target, pane.stdout, this.o.tmux);
			const { prompt, placeholder } = initial instanceof Promise ? await initial : initial;
			detail = { prompt };
			if (prompt.state !== "empty" && !placeholder) return skip("input-not-empty");
			const current = await this.session(t.name);
			if (!current) {
				this.contextUnknown(t, s, "unreadable");
				return skip("session-unknown");
			}
			detail = { session: current.session.sessionId, prompt };
			const unstable = () => {
				if (detail) detail.prompt = { state: "unknown", reason: "unstable" };
				return skip("input-not-empty");
			};
			if (placeholder && current.pid !== placeholder.pane.pid) return unstable();
			if (current.session.status !== "idle") return skip("session-busy");
			if (path.resolve(current.session.cwd) !== path.resolve(r.cwd)) return skip("cwd-mismatch");
			const transcript = await this.o.readTranscript(current.session);
			if (!transcript) {
				this.contextUnknown(t, s, current.session.sessionId);
				return skip("transcript-unknown");
			}
			if (now - transcript.mtimeMs < idleMs) return skip("transcript-recent");
			if (now - transcript.subagentMtimeMs < idleMs) return skip("subagent-recent");
			if (r.waitForCodex && (await this.codexBusy(r, s))) return skip("codex-busy");
			if (s.transitionSession !== null) {
				if (s.transitionSession === "") s.transitionSession = current.session.sessionId;
				if (s.transitionSession === current.session.sessionId && transcript?.tokens == null)
					return skip("transition-unknown");
				s.transitionSession = null;
			}
			const screen = screenContext(pane.stdout);
			const tokens = transcript?.tokens ?? screen.tokens;
			detail.pressure = pressure(r, transcript.tokens, screen.tokens, screen.left, a.events);
			let reason: string | null = null;
			if (r.maxTokens > 0 && tokens !== null && tokens >= r.maxTokens)
				reason = `文脈 ${tokens / 1000}k（閾値 ${r.maxTokens / 1000}k）`;
			if (r.maxTokens > 0 && tokens === null && screen.left !== null && screen.left <= r.contextPercent)
				reason = `残り ${screen.left}%`;
			if (!reason && r.maxEvents > 0 && a.events >= r.maxEvents) reason = `${a.events} 件のやり取り`;
			if (!reason && r.maxTokens > 0 && tokens === null && screen.left === null) {
				this.contextUnknown(t, s, current.session.sessionId);
			} else s.unknownSession = null;
			if (!reason)
				return skip(r.maxTokens > 0 && tokens === null && screen.left === null ? "context-unknown" : "below-threshold");
			// 別sessionへの切替や直接入力も、送信直前に読み直して拒否する。
			const latest = await this.session(t.name);
			if (!latest || latest.pid !== current.pid || latest.session.sessionId !== current.session.sessionId)
				return skip("session-unknown");
			if (latest.session.status !== "idle") return skip("session-busy");
			if (path.resolve(latest.session.cwd) !== path.resolve(r.cwd)) return skip("cwd-mismatch");
			const finalTarget = this.target(t.name);
			if (placeholder && finalTarget !== target) return unstable();
			const finalPane = await this.o.tmux(["capture-pane", "-p", "-t", finalTarget]);
			if (!finalPane.ok) return skip("capture-unknown");
			if (finalPane.stdout.includes(WORKING_MARK)) return skip("screen-working");
			if (PERMISSION_PROMPTS.some((p) => finalPane.stdout.includes(p))) return skip("permission-prompt");
			const inspected = this.inspectIdlePrompt(t, finalTarget, finalPane.stdout, this.o.tmux);
			const final = inspected instanceof Promise ? await inspected : inspected;
			detail.prompt = final.prompt;
			if (final.prompt.state !== "empty" && !final.placeholder) return skip("input-not-empty");
			let pin: RefreshPanePin | undefined;
			if (placeholder && final.placeholder) {
				const confirmed = final.placeholder;
				// 属性取得の間の session 更新も候補経路では確認する。
				const session = await this.o.readSession(confirmed.pane.pid);
				if (!session || session.sessionId !== latest.session.sessionId) return skip("session-unknown");
				if (session.status !== "idle") return skip("session-busy");
				if (path.resolve(session.cwd) !== path.resolve(r.cwd)) return skip("cwd-mismatch");
				if (
					session.updatedAt !== latest.session.updatedAt ||
					session.updatedAt !== current.session.updatedAt ||
					!samePlaceholder(placeholder, confirmed) ||
					this.target(t.name) !== target
				)
					return unstable();
				pin = {
					paneId: confirmed.pane.paneId,
					stillCurrent: async () =>
						this.target(t.name) === target &&
						(await stillPlaceholderPane(this.o.tmux, target, confirmed, this.o.verifyPlaceholderRenderer)),
				};
			}
			if (finalPane.stdout !== pane.stdout || Boolean(placeholder) !== Boolean(final.placeholder)) return unstable();
			// ファイルや tmux を読む間に入力が届いていたら、古い待機判定では clear しない。
			if (this.o.now() - this.o.activity(t.name).lastAt < idleMs) return skip("activity-race");
			// 上の await の間に wakeTick が送信を始めていたら見送る。ここから refreshing を立てるまでは同期（check-and-set）。
			if (s.wake.sending) return skip("wake-race");
			if (s.refreshing || this.phaseArmed.has(t.name)) return skip("refreshing");
			const result = await this.performRefresh(
				t,
				s,
				r,
				current.pid,
				current.session.sessionId,
				pane.stdout,
				reason,
				pin,
			);
			outcome = result.success;
			primary = result.success ? "refresh-success" : "refresh-failed";
		} finally {
			finish?.(primary, outcome, detail);
		}
	}

	/**
	 * /clear → 確認 → 再開プロンプトの実行部分。idle と強制整理が共用する。
	 * 呼ぶ側は最後の await から呼ぶまでの間に await を挟まない（refreshing の check-and-set をここで行うため）。
	 * 送る文字は定数と設定（r.prompt）だけで、Issue・next・handoff の本文は入れない。
	 */
	private async performRefresh(
		t: SessionTarget,
		s: SlotState,
		r: RefreshTarget,
		pid: string,
		oldSession: string,
		before: string,
		reason: string,
		pin?: RefreshPanePin,
	): Promise<RefreshResult> {
		s.refreshing = true;
		let result: RefreshResult = { success: false, reason: "clear の成功を確認できませんでした" };
		this.o.onRefresh(t.name, "start");
		try {
			const destination = () => pin?.paneId ?? this.target(t.name);
			const clear = await this.o.tmux(["send-keys", "-t", destination(), "-l", "/clear"]);
			if (!clear.ok) throw new Error("/clear を入力できませんでした");
			if (pin && !(await pin.stillCurrent())) throw new Error("整理先の pane が変わりました");
			const enter = await this.o.tmux(["send-keys", "-t", destination(), "Enter"]);
			if (!enter.ok) throw new Error("/clear を送信できませんでした");
			const next = await this.confirmClear(t.name, pid, oldSession, before, pin);
			if (!next) return result;
			s.transitionSession = next.sessionId;
			s.unknownSession = null;
			await this.o.wait(this.o.promptDelayMs);
			if (pin && !(await pin.stillCurrent())) throw new Error("整理先の pane が変わりました");
			const prompt = await this.o.tmux(["send-keys", "-t", destination(), "-l", r.prompt]);
			if (!prompt.ok) throw new Error("再開プロンプトを入力できませんでした");
			if (pin && !(await pin.stillCurrent())) throw new Error("整理先の pane が変わりました");
			const resumed = await this.o.tmux(["send-keys", "-t", destination(), "Enter"]);
			if (!resumed.ok) throw new Error("再開プロンプトを送信できませんでした");
			if (r.prompt === WAKE_PROMPT) this.wakeObserver?.({ project: t.name, causes: ["refresh"], decisions: [] });
			result = { success: true, reason };
		} catch (error) {
			result = { success: false, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			s.lastRefreshAt = this.o.now();
			s.refreshing = false;
			this.o.log(`supervisor: ${t.name} のコンテキスト整理${result.success ? "完了" : "失敗"}（${result.reason}）`);
			this.o.onRefresh(t.name, "done", result);
		}
		return result;
	}

	// --- harness-phase の遷移直後の強制整理 -------------------------------------------------------

	private forceLimit(t: SessionTarget | undefined): number {
		// 窓口は idle だけ。target に値が無い（旧い型付きリテラル）worker は既定を使う
		if (!t || t.name === "concierge" || !t.refresh) return 0;
		return t.refresh.forceMaxTokens ?? DEFAULT_FORCE_MAX_TOKENS;
	}

	private phaseTmux(): Tmux {
		const signal = this.phaseController.signal;
		return (args) => this.o.tmux(args, { timeoutMs: PHASE_READ_TIMEOUT_MS, signal });
	}

	private async codexState(t: SessionTarget): Promise<RefreshWaitState> {
		const r = t.refresh;
		if (!r) return "unknown";
		const list = await this.phaseTmux()(["list-panes", "-a", "-F", CODEX_PANE_FORMAT]);
		if (!list.ok) return "unknown";
		return classifyCodexPanes(list.stdout, [r.cwd, ...(r.worktreeRoot ? [r.worktreeRoot] : [])]);
	}

	/**
	 * 遷移の通知を受けた時点の、強制整理の候補確認（engine が呼ぶ）。worker はまだ作業中なので idle は求めない。
	 * 量は実判定と同じ forcePressure で、割合・件数からは換算しない。
	 */
	async phaseProbe(name: string): Promise<PhaseProbe> {
		const t = this.o.targets().find((x) => x.name === name);
		const limit = this.forceLimit(t);
		const r = t?.refresh;
		if (!t || t.startupError || !r || limit <= 0) return { ok: false, reason: "refresh-disabled" };
		const s = this.st(name);
		if (s.refreshing || this.phaseArmed.has(name)) return { ok: false, reason: "refreshing" };
		if (s.wake.sending) return { ok: false, reason: "wake-sending" };
		if (this.o.limit.wakeMaxAttempts > 0 && s.limited) return { ok: false, reason: "limited" };
		const tmux = this.phaseTmux();
		const current = await this.session(name, undefined, tmux);
		if (!current) return { ok: false, reason: "session-unknown" };
		if (path.resolve(current.session.cwd) !== path.resolve(r.cwd)) return { ok: false, reason: "cwd-mismatch" };
		const transcript = await this.o.readTranscript(current.session);
		if (!transcript) return { ok: false, reason: "transcript-unknown" };
		const pane = await this.capture(name, tmux);
		const screen = pane === null ? null : screenContext(pane).tokens;
		return {
			ok: true,
			pid: current.pid,
			sessionId: current.session.sessionId,
			pressure: forcePressure(limit, transcript.tokens, screen),
			codex: await this.codexState(t),
		};
	}

	/** 強制整理の判定を診断に1行だけ残す。可否には使わない。同じ phase の機会につき1回だけ呼ぶこと */
	recordPhaseDecision(
		project: string,
		reason: RefreshReason,
		extra: { session?: string | null; pressure?: RefreshPressure; result?: boolean; blockers?: RefreshReason[] } = {},
	) {
		if (!this.diagnosticsEnabled) return;
		const t = this.o.targets().find((x) => x.name === project);
		try {
			this.o.onRefreshDecision({
				project,
				session: extra.session ?? null,
				at: this.o.now(),
				tokens: extra.pressure?.tokens ?? null,
				source: extra.pressure?.source ?? "unknown",
				remainingPercent: null,
				overThreshold: extra.pressure?.overThreshold ?? null,
				primaryReason: reason,
				blockers: extra.blockers ?? (reason.startsWith("refresh-") || reason === "below-threshold" ? [] : [reason]),
				notObserved: [],
				trigger: "phase",
				thresholdTokens: this.forceLimit(t),
				...(extra.result !== undefined ? { result: extra.result } : {}),
			});
		} catch {
			/* 診断先の障害で整理を止めない */
		}
	}

	/** shutdown 用。待機中の強制整理を止め、所有する tmux 読取子を終了させる */
	cancelPhaseRefreshes() {
		this.stopping = true;
		this.phaseController.abort();
		this.phaseController = new AbortController();
	}

	/**
	 * checkpoint を受理した後、worker が次の作業を始めずにターンを終える（session が idle になる）のを最大 30 秒待ち、
	 * 安全が確認できたときだけ共通の performRefresh へ渡す。成立しなければ破棄して、既存の wake で worker を起こす。
	 * 失敗した機会は再試行しない。finalCheck は engine 側の最新状態（人待ち・CI・Task・世代）の再確認。
	 */
	requestPhaseRefresh(b: PhaseBoundary, finalCheck: PhaseFinalCheck): Promise<PhaseRefreshOutcome> {
		const name = b.project;
		if (this.phaseArmed.has(name)) return Promise.resolve({ success: false, reason: "phase-superseded" });
		this.phaseArmed.add(name);
		const controller = this.phaseController;
		return this.runPhaseRefresh(b, finalCheck, controller.signal).finally(() => this.phaseArmed.delete(name));
	}

	private async runPhaseRefresh(
		b: PhaseBoundary,
		finalCheck: PhaseFinalCheck,
		signal: AbortSignal,
	): Promise<PhaseRefreshOutcome> {
		const name = b.project;
		const t0 = this.o.targets().find((x) => x.name === name);
		const s = this.st(name);
		const deadline = this.o.now() + this.o.phaseDeadlineMs;
		// checkpoint を受理した時刻。subagent の更新がこれより後にあれば、worker は Agent を動かし続けている。
		// ticket の発行時刻にしないのは、Agent 内の harness-phase の後に tool_result・最終応答が必ず書かれるため
		const acceptedAt = this.o.now();
		// 絶対期限は I/O（tmux・gh）にも効かせる。ループの周回判定だけだと I/O 1回ぶん超過する
		const io = AbortSignal.any([signal, AbortSignal.timeout(this.o.phaseDeadlineMs)]);
		const a0 = this.o.activity(name);
		let reason: RefreshReason = "phase-expired";
		let step: PhaseStep = { kind: "wait" };
		try {
			for (let i = 0; i <= PHASE_MAX_POLLS; i++) {
				if (signal.aborted) {
					reason = "phase-superseded";
					break;
				}
				if (this.o.now() >= deadline) break;
				if (i > 0) await this.o.wait(this.o.phasePollMs);
				step = await this.phaseStep(b, s, a0, finalCheck, io, acceptedAt);
				if (signal.aborted) {
					reason = "phase-superseded";
					step = { kind: "wait" };
					break;
				}
				if (io.aborted) {
					reason = "phase-expired";
					step = { kind: "wait" };
					break;
				}
				if (step.kind === "wait") continue;
				if (step.kind === "abort") reason = step.reason;
				break;
			}
		} catch {
			reason = "decision-unknown";
			step = { kind: "abort", reason };
		}
		const limit = this.forceLimit(this.o.targets().find((x) => x.name === name) ?? t0);
		if (step.kind === "go") {
			const r = this.o.targets().find((x) => x.name === name)?.refresh;
			if (r) {
				const result = await this.performRefresh(
					this.o.targets().find((x) => x.name === name) as SessionTarget,
					s,
					r,
					step.pid,
					step.sessionId,
					step.pane,
					`文脈 ${(step.tokens ?? 0) / 1000}k（強制閾値 ${limit / 1000}k・${b.phase} の直後）`,
				);
				const done: RefreshReason = result.success ? "refresh-success" : "refresh-failed";
				this.recordPhaseDecision(name, done, {
					session: step.sessionId,
					pressure: forcePressure(limit, step.tokens, null),
					result: result.success,
				});
				return { success: result.success, reason: done };
			}
			reason = "refresh-disabled";
		}
		// 待ち続けた worker を放置しない。成立しなかった機会は破棄し、再試行は既存の wake に任せる
		this.recordPhaseDecision(name, reason, { session: b.sessionId });
		// 停止中（cancelPhaseRefreshes 後）は worker を起こさない。engine がソケットを閉じる前に wake が通るのを防ぐ
		if (signal.aborted) return { success: false, reason };
		// armed のままだと maybeWake が見送ってしまうので、起こしを積む前に解く
		this.phaseArmed.delete(name);
		this.requestWake(name, "phase-refresh-skipped");
		this.wakeTick().catch(() => {});
		return { success: false, reason };
	}

	/** 1回の安全確認。wait は「まだ停止点でない」だけで、abort は成立しないと確定したとき */
	private async phaseStep(
		b: PhaseBoundary,
		s: SlotState,
		a0: { events: number; lastAt: number },
		finalCheck: PhaseFinalCheck,
		signal: AbortSignal,
		acceptedAt: number,
	): Promise<PhaseStep> {
		const abort = (reason: RefreshReason): PhaseStep => ({ kind: "abort", reason });
		const name = b.project;
		const t = this.o.targets().find((x) => x.name === name);
		const r = t?.refresh;
		const limit = this.forceLimit(t);
		if (!t || t.startupError || !r || limit <= 0) return abort("refresh-disabled");
		if (s.refreshing) return abort("refreshing");
		if (s.wake.sending) return abort("wake-race");
		if (this.o.limit.wakeMaxAttempts > 0 && s.limited) return abort("limited");
		if (!this.o.isLive(name)) return abort("channel-offline");
		const sameActivity = () => {
			const a = this.o.activity(name);
			return a.events === a0.events && a.lastAt === a0.lastAt;
		};
		if (!sameActivity()) return abort("activity-race");
		const tmux: Tmux = (args) => this.o.tmux(args, { timeoutMs: PHASE_READ_TIMEOUT_MS, signal });
		const current = await this.session(name, undefined, tmux);
		if (!current || current.pid !== b.pid || current.session.sessionId !== b.sessionId) return abort("session-unknown");
		if (path.resolve(current.session.cwd) !== path.resolve(r.cwd)) return abort("cwd-mismatch");
		if (current.session.status !== "idle") return { kind: "wait" };
		const activity = await this.o.readBoundaryActivity(current.session, b.id);
		if (activity === "waiting") return { kind: "wait" };
		if (activity === "unknown") return abort("transcript-unknown");
		if (activity === "active") return abort("worker-active");
		const pane = await this.capture(name, tmux);
		if (pane === null) return abort("capture-unknown");
		if (pane.includes(WORKING_MARK)) return { kind: "wait" };
		if (PERMISSION_PROMPTS.some((p) => pane.includes(p)) || pane.includes(DEV_CHANNEL_PROMPT))
			return abort("permission-prompt");
		if (inspectPrompt(pane).state !== "empty") return abort("input-not-empty");
		const first = await this.o.readTranscript(current.session);
		if (!first) return abort("transcript-unknown");
		if (first.subagentMtimeMs >= acceptedAt) return abort("subagent-recent");
		await this.o.wait(this.o.phaseQuietMs);
		const second = await this.o.readTranscript(current.session);
		if (!second) return abort("transcript-unknown");
		// 1秒の間に書込みがあった（最後の応答の書込み途中など）。次の確認でもう一度見る
		if (first.mtimeMs !== second.mtimeMs || first.subagentMtimeMs !== second.subagentMtimeMs) return { kind: "wait" };
		const codex = await this.codexState(t);
		if (codex === "busy") return abort("codex-busy");
		if (codex === "unknown") return abort("codex-unknown");
		const screen = screenContext(pane).tokens;
		const pressureNow = forcePressure(limit, second.tokens, screen);
		if (pressureNow.overThreshold === null) return abort("context-unknown");
		if (pressureNow.overThreshold !== true) return abort("below-threshold");
		const gate = await finalCheck(signal);
		if (gate) return abort(gate);
		// 送信直前の再確認（別 session への切替や直接入力も拒否する）
		const latest = await this.session(name, undefined, tmux);
		if (!latest || latest.pid !== current.pid || latest.session.sessionId !== current.session.sessionId)
			return abort("session-unknown");
		if (latest.session.status !== "idle") return abort("session-busy");
		if (path.resolve(latest.session.cwd) !== path.resolve(r.cwd)) return abort("cwd-mismatch");
		const finalPane = await this.capture(name, tmux);
		if (finalPane === null) return abort("capture-unknown");
		if (finalPane.includes(WORKING_MARK)) return abort("screen-working");
		if (PERMISSION_PROMPTS.some((p) => finalPane.includes(p))) return abort("permission-prompt");
		if (inspectPrompt(finalPane).state !== "empty" || finalPane !== pane) return abort("input-not-empty");
		if (!sameActivity()) return abort("activity-race");
		if (signal.aborted) return abort("phase-superseded");
		// ここから performRefresh の refreshing 確定までは await を挟まない
		if (s.wake.sending) return abort("wake-race");
		if (s.refreshing) return abort("refreshing");
		return {
			kind: "go",
			pid: current.pid,
			sessionId: current.session.sessionId,
			pane: finalPane,
			tokens: pressureNow.tokens,
		};
	}

	/** 自動起動を止めたセッションを再開させる */
	reset(name: string) {
		this.state.delete(name);
	}

	/**
	 * ウィンドウを閉じて、次の巡回で起動し直させる。session には閉じる側（変更前）のセッションを渡す。
	 * 今の targets から求めないのは、モードの切り替えで起動先のセッションが変わった直後にも
	 * 古いウィンドウを閉じられるようにするため（残すと同じプロジェクトの worker が2つ動く）。
	 */
	async restart(name: string, session?: string) {
		const t = this.o.targets().find((x) => x.name === name);
		const s = session ?? (t ? this.sessionOf(t) : this.o.tmuxSession);
		await this.o.tmux(["kill-window", "-t", `${s}:${windowName(name)}`]);
		this.reset(name);
	}
}
