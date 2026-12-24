// Supervisor が保証すること:
// - 窓口・worker のセッションもウィンドウも無ければ tmux に起動する
// - 繋がっている・ウィンドウがある間は二重に起動しない
// - 起動直後の開発用 channel の確認にだけ自動で答える（フォルダの信頼などには答えない）
// - 起動したのに繋がってこなければ一度だけ知らせる
// - 短時間に落ち続けたら自動起動を止めて知らせ、reset で再開する
// - 繋がったら最初のプロンプトを一度だけ入れる
// - 許可確認で止まり続けていたら一度だけ知らせる
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_WORKER_LIMIT, type WorkerLimit } from "../src/limit.ts";
import { pressure } from "../src/refresh.ts";
import {
	type LimitedEntry,
	type RefreshResult,
	type ScreenNotice,
	type SessionTarget,
	Supervisor,
	shq,
} from "../src/supervisor.ts";

function setup(opts: { windows?: string[] | null; live?: Set<string>; pane?: string } = {}) {
	let now = 0;
	const calls: string[][] = [];
	const notes: [string, string][] = [];
	const notices: ScreenNotice[] = [];
	const state = {
		windows: opts.windows ?? null,
		pane: opts.pane ?? "",
		// display-message の応答（pane_id・dead・mode・input_off・sync・window_panes）
		paneInfo: "%3\t0\t0\t0\t0\t1",
		failEnter: false,
	};
	const live = opts.live ?? new Set<string>();
	const targets: SessionTarget[] = [
		{ name: "kishimen-tool", cwd: "/w/k", command: "claude --x", initialPrompt: "/discord-loop-engine:issue-loop" },
	];
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => targets,
		tmux: async (args) => {
			calls.push(args);
			if (args[0] === "capture-pane") return { ok: true, stdout: state.pane };
			if (args[0] === "display-message") return { ok: true, stdout: state.paneInfo };
			if (args[0] === "send-keys" && state.failEnter) return { ok: false, stdout: "" };
			if (args[0] === "list-windows")
				return state.windows === null ? { ok: false, stdout: "" } : { ok: true, stdout: state.windows.join("\n") };
			return { ok: true, stdout: "" };
		},
		isLive: (n) => live.has(n),
		notify: (n, t) => notes.push([n, t]),
		onScreenNotice: (_n, x) => notices.push(x),
		now: () => now,
		promptDelayMs: 0,
	});
	return {
		sup,
		calls,
		notes,
		notices,
		state,
		live,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const spawns = (calls: string[][]) => calls.filter((c) => c[0] === "new-window" || c[0] === "new-session");

test("セッションが無ければ新しい tmux セッションに起動する", async () => {
	const { sup, calls } = setup();
	await sup.tick();
	assert.deepEqual(spawns(calls), [
		["new-session", "-d", "-s", "dle", "-n", "dle-kishimen-tool", "-c", "/w/k", "claude --x"],
	]);
});

test("セッションが既にあれば「セッション名:」を指定して新しいウィンドウを足す", async () => {
	// 「-t dle」だと tmux が窓名 dle-concierge の前方一致と解釈し、その番号に作ろうとして失敗する
	const { sup, calls } = setup({ windows: ["dle-concierge"] });
	await sup.tick();
	assert.deepEqual(spawns(calls), [
		["new-window", "-d", "-t", "dle:", "-n", "dle-kishimen-tool", "-c", "/w/k", "claude --x"],
	]);
});

test("繋がっている・ウィンドウがある間は二重に起動しない", async () => {
	const a = setup({ windows: [], live: new Set(["kishimen-tool"]) });
	await a.sup.tick();
	assert.equal(spawns(a.calls).length, 0);
	const b = setup({ windows: ["dle-kishimen-tool"] });
	await b.sup.tick();
	assert.equal(spawns(b.calls).length, 0);
});

test("開発用 channel の確認にだけ Enter で答える", async () => {
	const { sup, calls, state } = setup({ windows: [] });
	await sup.tick();
	state.windows = ["dle-kishimen-tool"];
	state.pane = "WARNING: Loading development channels\n❯ 1. I am using this for local development\n  2. Exit";
	await sup.tick();
	await sup.tick();
	assert.deepEqual(
		calls.filter((c) => c[0] === "send-keys"),
		[["send-keys", "-t", "%3", "Enter"]],
	);
	const other = setup({ windows: [] });
	await other.sup.tick();
	other.state.windows = ["dle-kishimen-tool"];
	other.state.pane = "Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder";
	await other.sup.tick();
	assert.ok(!other.calls.some((c) => c[0] === "send-keys"));
});

test("起動したのに繋がってこなければ一度だけ知らせる", async () => {
	const { sup, notes, state, advance } = setup({ windows: [] });
	await sup.tick();
	state.windows = ["dle-kishimen-tool"];
	advance(4 * 60_000);
	await sup.tick();
	await sup.tick();
	assert.equal(notes.length, 1);
	assert.match(notes[0]?.[1] ?? "", /tmux attach -t dle/);
});

test("10 分に 3 回落ちたら自動起動を止めて知らせ、reset で再開する", async () => {
	const { sup, calls, notes, advance } = setup({ windows: [] });
	for (let i = 0; i < 5; i++) {
		await sup.tick();
		advance(60_000);
	}
	assert.equal(spawns(calls).length, 3);
	assert.equal(notes.length, 1);
	sup.reset("kishimen-tool");
	await sup.tick();
	assert.equal(spawns(calls).length, 4);
});

test("繋がったら最初のプロンプトを一度だけ入れる", async () => {
	const { sup, calls } = setup();
	await sup.tick();
	await sup.onRegistered("kishimen-tool");
	await sup.onRegistered("kishimen-tool");
	assert.deepEqual(
		calls.filter((c) => c[0] === "send-keys"),
		[
			["send-keys", "-t", "dle:dle-kishimen-tool", "-l", "/discord-loop-engine:issue-loop"],
			["send-keys", "-t", "dle:dle-kishimen-tool", "Enter"],
		],
	);
});

test("許可確認で止まり続けていたら一度だけ知らせる", async () => {
	const { sup, notes } = setup({
		windows: ["dle-kishimen-tool"],
		live: new Set(["kishimen-tool"]),
		pane: " Do you want to proceed?\n ❯ 1. Yes",
	});
	await sup.tick();
	assert.equal(notes.length, 0, "一瞬の確認では知らせない");
	await sup.tick();
	await sup.tick();
	assert.equal(notes.length, 1);
	assert.match(notes[0]?.[1] ?? "", /許可の確認で止まっています/);
});

test("シェルに渡す引数を安全に囲む", () => {
	assert.equal(shq("plain-arg_1.2"), "plain-arg_1.2");
	assert.equal(shq("Bash(gh issue:*)"), "'Bash(gh issue:*)'");
	assert.equal(shq("it's"), `'it'\\''s'`);
});

test("tmuxSession を指定したセッションは、その tmux セッションで起動する（native のリポジトリが前提にしている名前）", async () => {
	const calls: string[][] = [];
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => [
			{ name: "concierge", cwd: "/h/c", command: "claude --c", initialPrompt: "" },
			{
				name: "oogiri-doc",
				cwd: "/w/o",
				command: "claude --o",
				initialPrompt: "/parallel-cycle-loop",
				tmuxSession: "dev",
			},
		],
		tmux: async (args) => {
			calls.push(args);
			return args[0] === "list-windows" ? { ok: false, stdout: "" } : { ok: true, stdout: "" };
		},
		isLive: () => false,
		notify: () => {},
		promptDelayMs: 0,
	});
	await sup.tick();
	assert.deepEqual(
		calls.filter((c) => c[0] === "new-session").map((c) => [c[3], c[5]]),
		[
			["dle", "dle-concierge"],
			["dev", "dle-oogiri-doc"],
		],
	);
	await sup.onRegistered("oogiri-doc");
	assert.deepEqual(
		calls.find((c) => c[0] === "send-keys"),
		["send-keys", "-t", "dev:dle-oogiri-doc", "-l", "/parallel-cycle-loop"],
	);
});

function refreshSetup(o: {
	events?: number;
	idleMs?: number;
	pane?: string;
	worker?: boolean;
	tokens?: number | null;
	status?: string;
	sessionMissing?: boolean;
	transcriptMissing?: boolean;
	readFailure?: boolean;
	cwd?: string;
	codexFail?: boolean;
	failCommand?: string;
	paneAfterClear?: string;
	sessionMissingAfterClear?: boolean;
	newTokens?: number | null;
	confirmAfter?: number;
	clearConfirmMs?: number;
	onReadTranscript?: () => void;
	logAge?: number;
	subagentAge?: number;
	confirm?: boolean;
	codex?: string;
	worktreeRoot?: string;
	startupError?: string;
	maxTokens?: number;
	maxEvents?: number;
}) {
	const calls: string[][] = [];
	const phases: [string, RefreshResult | undefined][] = [];
	const notes: string[] = [];
	let now = 10 * 60_000;
	let cleared = false;
	let resumed = false;
	let confirmationReads = 0;
	const waits: number[] = [];
	const name = o.worker ? "worker" : "concierge";
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => [
			{
				name,
				cwd: "/c",
				command: "claude",
				startupError: o.startupError,
				initialPrompt: "/loop",
				refresh: {
					prompt: o.worker ? "/loop" : "/discord-loop-engine:concierge refresh",
					maxEvents: o.maxEvents ?? (o.worker ? 0 : 40),
					maxTokens: o.maxTokens ?? 100000,
					contextPercent: 15,
					idleSeconds: 180,
					cooldownMinutes: 30,
					worktreeRoot: o.worktreeRoot,
					waitForCodex: o.worker ?? false,
					codexIgnoreAfterMinutes: 120,
					cwd: "/c",
				},
			},
		],
		tmux: async (args) => {
			calls.push(args);
			if (o.failCommand && args.includes(o.failCommand)) return { ok: false, stdout: "" };
			if (args[0] === "list-windows") return { ok: true, stdout: `dle-${name}` };
			if (args[0] === "list-panes") return { ok: !o.codexFail, stdout: o.codex ?? "" };
			if (args[0] === "capture-pane")
				return {
					ok: true,
					stdout: cleared && o.paneAfterClear !== undefined ? o.paneAfterClear : (o.pane ?? "会話の履歴\n❯ "),
				};
			if (args[0] === "display-message") return { ok: true, stdout: "123" };
			if (args.includes("/clear")) cleared = true;
			if (args.includes("/loop") || args.includes("/discord-loop-engine:concierge refresh")) resumed = true;
			return { ok: true, stdout: "" };
		},
		readSession: async () => {
			if (o.sessionMissing || (cleared && o.sessionMissingAfterClear)) return null;
			if (cleared) confirmationReads++;
			return {
				sessionId: cleared && o.confirm !== false && confirmationReads >= (o.confirmAfter ?? 1) ? "new" : "old",
				cwd: o.cwd ?? "/c",
				status: o.status ?? "idle",
				updatedAt: now - (o.logAge ?? 300000),
			};
		},
		readTranscript: async () => {
			o.onReadTranscript?.();
			return o.readFailure
				? null
				: {
						tokens: resumed
							? (o.newTokens ?? null)
							: o.transcriptMissing
								? null
								: o.tokens === undefined
									? 100000
									: o.tokens,
						mtimeMs: now - (o.logAge ?? 300000),
						subagentMtimeMs: o.subagentAge === undefined ? 0 : now - o.subagentAge,
					};
		},
		isLive: () => true,
		notify: () => {},
		activity: () => ({ events: o.events ?? 0, lastAt: now - (o.idleMs ?? 300000) }),
		onRefresh: (_n, phase, result) => phases.push([phase, result]),
		onRefreshSkipped: (_n, reason) => notes.push(reason),
		now: () => now,
		promptDelayMs: 0,
		clearConfirmMs: o.clearConfirmMs ?? 0,
		wait: async (ms) => {
			waits.push(ms);
		},
	});
	const typed = () => calls.filter((c) => c[0] === "send-keys" && c.includes("-l")).map((c) => c.at(-1));
	return {
		sup,
		waits,
		typed,
		phases,
		notes,
		advance: (ms = 180000) => {
			now += ms;
		},
	};
}

test("起動直後の猶予の後、worker は入力件数がゼロでも閾値ちょうどで clear して起動プロンプトで再開する", async () => {
	const h = refreshSetup({ worker: true });
	await h.sup.tick();
	assert.deepEqual(h.typed(), []);
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear", "/loop"]);
	assert.equal(h.phases[0]?.[0], "start");
	assert.equal(h.phases[1]?.[1]?.success, true);
	assert.match(h.phases[1]?.[1]?.reason ?? "", /100k/);
});

test("窓口の件数条件はトークン量と独立して残り、refresh 引数で挨拶を抑止する", async () => {
	const h = refreshSetup({ events: 40, tokens: 99999 });
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear", "/discord-loop-engine:concierge refresh"]);
});

test("待機条件が一つでも欠けると clear しない", async () => {
	for (const o of [
		{ idleMs: 30000 },
		{ status: "busy" },
		{ status: "unknown" },
		{ cwd: "/other" },
		{ readFailure: true, pane: "~100k uncached\n❯ " },
		{ codexFail: true },
		{ sessionMissing: true },
		{ logAge: 30000 },
		{ subagentAge: 30000 },
		{ pane: "❯ 入力途中" },
		{ pane: "❯ \n入力の続き" },
		{ pane: "不明な画面" },
		{ pane: "esc to interrupt\n❯ " },
		{ pane: "Do you want to proceed?\n❯ " },
		{ tokens: 99999 },
		{ maxTokens: 0 },
	]) {
		const h = refreshSetup({ worker: true, ...o });
		h.advance();
		await h.sup.tick();
		assert.deepEqual(h.typed(), [], JSON.stringify(o));
	}
});

test("会話ログを優先し、読めないときは uncached・新旧の残り割合にフォールバックする", async () => {
	for (const pane of [
		"~100k uncached",
		"15% until auto-compact",
		"85% context used",
		"Context left until auto-compact: 15%",
		"15% context left",
	]) {
		const h = refreshSetup({ worker: true, tokens: null, pane: `${pane}\n❯ ` });
		h.advance();
		await h.sup.tick();
		assert.equal(h.typed()[0], "/clear", pane);
	}
	const h = refreshSetup({ worker: true, tokens: 99999, pane: "~200k uncached\n❯ " });
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), []);
	const missing = refreshSetup({ worker: true, transcriptMissing: true, pane: "~100k uncached\n❯ " });
	missing.advance();
	await missing.sup.tick();
	assert.equal(missing.typed()[0], "/clear");
});

test("同じプロジェクト配下の Codex だけを待ち、2時間残り続けた窓は無視する", async () => {
	for (const cwd of ["/c", "/c/.worktrees/issue-2", "/other", "/c-other"]) {
		const h = refreshSetup({ worker: true, codex: `codex-impl-2\t${cwd}\t@9` });
		h.advance();
		await h.sup.tick();
		const same = cwd === "/c" || cwd.startsWith("/c/");
		assert.equal(h.typed().length, same ? 0 : 2, cwd);
		if (same) {
			h.advance(120 * 60000);
			await h.sup.tick();
			assert.equal(h.typed()[0], "/clear");
		}
	}
});

test("clear の成功確認ができなければ再開せず、失敗結果を返して冷却する", async () => {
	const h = refreshSetup({ worker: true, confirm: false });
	h.advance();
	await h.sup.tick();
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear"]);
	assert.equal(h.phases[1]?.[1]?.success, false);
	h.advance(30 * 60000);
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear", "/clear"]);
});

test("文脈量不明の通知は状態ごとに一度だけで、冷却中と clear 後の usage 待ちには出さない", async () => {
	const h = refreshSetup({ worker: true, tokens: null });
	h.advance();
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(h.notes.length, 1);
	const ok = refreshSetup({ worker: true });
	ok.advance();
	await ok.sup.tick();
	await ok.sup.tick();
	ok.advance(30 * 60000);
	await ok.sup.tick();
	assert.equal(ok.notes.length, 0);
	assert.deepEqual(ok.typed(), ["/clear", "/loop"]);
});

test("clear の成功確認は1秒間隔・最大15秒で、成功するまで再開を送らない", async () => {
	const delayed = refreshSetup({ worker: true, confirmAfter: 4, clearConfirmMs: 15000 });
	delayed.advance();
	await delayed.sup.tick();
	assert.deepEqual(delayed.waits, [1000, 1000, 1000, 0]);
	assert.deepEqual(delayed.typed(), ["/clear", "/loop"]);
	const failed = refreshSetup({ worker: true, confirm: false, clearConfirmMs: 15000 });
	failed.advance();
	await failed.sup.tick();
	assert.equal(
		failed.waits.reduce((a, b) => a + b, 0),
		15000,
	);
	assert.deepEqual(failed.typed(), ["/clear"]);
});

test("clear 後にセッションが読めないときは、会話が消えた空プロンプトだけを成功の代替にする", async () => {
	const ok = refreshSetup({ worker: true, sessionMissingAfterClear: true, paneAfterClear: "❯ \n" });
	ok.advance();
	await ok.sup.tick();
	assert.deepEqual(ok.typed(), ["/clear", "/loop"]);
	const unknown = refreshSetup({ worker: true, sessionMissingAfterClear: true });
	unknown.advance();
	await unknown.sup.tick();
	assert.deepEqual(unknown.typed(), ["/clear"]);
});

test("tmux への送信失敗も done を呼んで冷却し、再開を送らない", async () => {
	const h = refreshSetup({ worker: true, failCommand: "/clear" });
	h.advance();
	await h.sup.tick();
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear"]);
	assert.equal(h.phases[1]?.[1]?.success, false);
	assert.match(h.phases[1]?.[1]?.reason ?? "", /入力できません/);
});

test("usage が現れたら遷移状態を解除し、次の閾値超過を判定できる", async () => {
	const options = { worker: true, newTokens: null as number | null };
	const h = refreshSetup(options);
	h.advance();
	await h.sup.tick();
	h.advance(30 * 60000);
	await h.sup.tick();
	assert.deepEqual(h.typed(), ["/clear", "/loop"]);
	options.newTokens = 99999;
	await h.sup.tick();
	options.newTokens = 100000;
	await h.sup.tick();
	assert.equal(h.typed().filter((text) => text === "/clear").length, 2);
});

test("並行した tick から二重に clear しない", async () => {
	const h = refreshSetup({ worker: true });
	h.advance();
	await Promise.all([h.sup.tick(), h.sup.tick()]);
	assert.deepEqual(h.typed(), ["/clear", "/loop"]);
});

test("文脈量不明から復旧した後に再び不明になれば見送りを再通知する", async () => {
	const options = { worker: true, tokens: null as number | null };
	const h = refreshSetup(options);
	h.advance();
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(h.notes.length, 1);
	options.tokens = 99999;
	await h.sup.tick();
	options.tokens = null;
	await h.sup.tick();
	assert.equal(h.notes.length, 2);
});

test("待機判定中に新しい入力が届いた場合は clear を見送る", async () => {
	const options = {
		worker: true,
		idleMs: 300000,
		onReadTranscript: () => {
			options.idleMs = 0;
		},
	};
	const h = refreshSetup(options);
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), []);
});

test("W6: 外部Codexの境界、壊れた列挙、id/cwdごとの120分観測", async () => {
	for (const cwd of ["/c", "/c/.worktrees/issue-2", "/external/p/issue-2", "/external/p-other/issue-2", "/other"]) {
		const same = cwd === "/c" || cwd.startsWith("/c/") || cwd.startsWith("/external/p/");
		const o = { worker: true, worktreeRoot: "/external/p", codex: `codex-impl-2\t${cwd}\t@9` };
		const h = refreshSetup(o);
		h.advance();
		await h.sup.tick();
		assert.equal(h.typed().length, same ? 0 : 2, cwd);
		if (same) {
			h.advance(120 * 60000);
			o.codex = `codex-impl-2\t${cwd}\t@10`;
			await h.sup.tick();
			assert.equal(h.typed().length, 0);
			h.advance(120 * 60000);
			await h.sup.tick();
			assert.equal(h.typed()[0], "/clear");
		}
	}
	for (const o of [{ codex: "broken" }, { codexFail: true }, { startupError: "p worktreeRoot: invalid" }]) {
		const h = refreshSetup({ worker: true, worktreeRoot: "/external/p", ...o });
		h.advance();
		await h.sup.tick();
		assert.equal(h.typed().length, 0);
	}
	const o = { worker: true, worktreeRoot: "/external/p", codex: "codex-impl-2\t/external/p/issue-2\t@9" };
	const h = refreshSetup(o);
	h.advance();
	await h.sup.tick();
	h.advance(120 * 60000);
	o.codex = "codex-impl-2\t/external/p/issue-3\t@9";
	await h.sup.tick();
	assert.equal(h.typed().length, 0);
});

test("W6: startupErrorは初回からlogと通知、連投せず別projectを起動", async () => {
	const logs: string[] = [],
		notes: string[] = [],
		calls: string[][] = [];
	const reason = "bad worktreeRoot: 文字列/null/未指定で指定してください";
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => [
			{ name: "bad", cwd: "/bad", command: "", initialPrompt: "", startupError: reason },
			{ name: "good", cwd: "/good", command: "claude", initialPrompt: "" },
		],
		tmux: async (args) => {
			calls.push(args);
			return { ok: true, stdout: "" };
		},
		isLive: () => false,
		log: (s) => logs.push(s),
		notify: (n, s) => notes.push(`${n}: ${s}`),
	});
	await sup.tick();
	await sup.tick();
	assert.equal(notes.length, 1);
	assert.ok(logs.some((s) => s.includes(reason)));
	assert.ok(notes[0]?.includes(reason));
	assert.ok(calls.some((c) => c[0] === "new-window" && c.includes("dle-good")));
	assert.ok(!calls.some((c) => c.includes("dle-bad")));
});

// --- idle の worker を起こす（#32） ---------------------------------------------------------
const IDLE = "会話の履歴\n❯ ";

function wakeSetup(
	o: {
		panes?: (string | null)[]; // capture のたびに順に返す（尽きたら最後を繰り返す）
		styled?: (string | null)[]; // capture-pane -e のたびに順に返す。省略時は直前の属性なしの画面（SGR なし）
		wake?: boolean;
		live?: boolean;
		status?: string;
		sessionMissing?: boolean;
		logAge?: number;
		failFlags?: Set<string>; // "-l" / "Enter" を失敗させる
		onWait?: () => void;
		onSend?: (key: string) => void;
		limit?: Partial<WorkerLimit>;
	} = {},
) {
	const calls: string[][] = [];
	const skipped: string[] = [];
	const limits: LimitedEntry[][] = [];
	const gaveUps: { names: string[]; attempts: number }[] = [];
	const state = {
		panes: o.panes ?? [IDLE],
		i: 0,
		si: 0,
		styled: o.styled,
		last: null as string | null,
		live: o.live ?? true,
		fail: o.failFlags ?? new Set<string>(),
		now: 10 * 60_000,
		mono: 0,
		status: o.status ?? "idle",
	};
	const notices: ScreenNotice[] = [];
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => [
			{
				name: "w",
				cwd: "/c",
				command: "claude",
				initialPrompt: "/other-prompt",
				...(o.wake === false ? {} : { wake: { enabled: true } }),
			},
		],
		tmux: async (args) => {
			calls.push(args);
			if (args[0] === "list-windows") return { ok: true, stdout: "dle-w" };
			if (args[0] === "display-message") return { ok: true, stdout: "123" };
			if (args[0] === "capture-pane") {
				if (args.includes("-e")) {
					const q = state.styled ? state.styled[Math.min(state.si++, state.styled.length - 1)] : state.last;
					return q === null || q === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: q };
				}
				const p = state.panes[Math.min(state.i++, state.panes.length - 1)];
				state.last = p ?? null;
				return p === null || p === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: p };
			}
			if (args[0] === "send-keys") {
				const key = args.includes("-l") ? "-l" : "Enter";
				o.onSend?.(key);
				if (state.fail.has(key)) return { ok: false, stdout: "" };
			}
			return { ok: true, stdout: "" };
		},
		readSession: async () =>
			o.sessionMissing ? null : { sessionId: "s", cwd: "/c", status: state.status, updatedAt: 0 },
		readTranscript: async () => ({
			tokens: 1,
			mtimeMs: state.now - (o.logAge ?? 60_000),
			subagentMtimeMs: 0,
		}),
		isLive: () => state.live,
		notify: () => {},
		onWakeSkipped: (_n, r) => skipped.push(r),
		onScreenNotice: (_n, x) => notices.push(x),
		monotonicNow: () => state.mono,
		now: () => state.now,
		promptDelayMs: 0,
		wait: async () => o.onWait?.(),
		limit: { ...DEFAULT_WORKER_LIMIT, ...o.limit },
		onLimit: (e) => limits.push(e),
		onLimitGaveUp: (e) => gaveUps.push(e),
	});
	const keys = () => calls.filter((c) => c[0] === "send-keys").map((c) => c.slice(3).join(" "));
	return {
		sup,
		calls,
		skipped,
		notices,
		limits,
		gaveUps,
		state,
		keys,
		advance: (ms: number) => {
			state.now += ms;
		},
	};
}

const WAKE = "/discord-loop-engine:issue-loop";

test("起こし: 空の入力欄・idle・静止した画面なら WAKE_PROMPT と Enter を 1 回ずつ送る", async () => {
	const h = wakeSetup();
	h.sup.requestWake("w", "回答 A-1");
	h.sup.requestWake("w", "queued #3");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	await h.sup.wakeTick();
	assert.equal(h.keys().length, 2, "複数の理由は 1 回にまとまり、送信後は pending が残らない");
});

test("起こし: 作業中・確認画面・入力途中・❯ なし・画面が動いている・取得失敗は送らず、直ったら次で送る", async () => {
	for (const bad of ["esc to interrupt\n❯ ", "Do you want to proceed?\n❯ ", "❯ 入力途中", "何もない画面", null]) {
		const h = wakeSetup({ panes: [bad, bad, bad] });
		h.sup.requestWake("w", "dispatch");
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [], String(bad));
		h.state.panes = [IDLE];
		h.state.i = 0;
		await h.sup.wakeTick();
		assert.equal(h.keys().length, 2, `直ったら送る: ${bad}`);
	}
	const moving = wakeSetup({ panes: [IDLE, `${IDLE}\n続き`, IDLE] });
	moving.sup.requestWake("w", "dispatch");
	await moving.sup.wakeTick();
	assert.deepEqual(moving.keys(), []);
});

test("起こし: セッションを読めない・idle でない・直前まで動いていた worker には送らない（読めないときの journal は 1 回）", async () => {
	const unreadable = wakeSetup({ sessionMissing: true });
	unreadable.sup.requestWake("w", "dispatch");
	await unreadable.sup.wakeTick();
	await unreadable.sup.wakeTick();
	assert.deepEqual(unreadable.keys(), []);
	assert.equal(unreadable.skipped.length, 1);
	assert.match(unreadable.skipped[0] ?? "", /判定できない/);
	for (const o of [{ status: "busy" }, { logAge: 5_000 }]) {
		const h = wakeSetup(o);
		h.sup.requestWake("w", "dispatch");
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [], JSON.stringify(o));
	}
});

test("起こし: 非 live・wake 未設定の target は送らない", async () => {
	const dead = wakeSetup({ live: false });
	dead.sup.requestWake("w", "dispatch");
	await dead.sup.wakeTick();
	assert.deepEqual(dead.keys(), []);
	const native = wakeSetup({ wake: false });
	native.sup.requestWake("w", "dispatch");
	await native.sup.wakeTick();
	assert.deepEqual(native.keys(), []);
});

test("起こし: 判定中に二重に maybeWake が走っても送信は 1 回で、通常 tick と wakeTick が重なっても同じ", async () => {
	let h: ReturnType<typeof wakeSetup>;
	let nested: Promise<void> | null = null;
	h = wakeSetup({
		onWait: () => {
			// probe の待ち中に通常 tick が来る
			nested ??= h.sup.tick();
		},
	});
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	await nested;
	assert.equal(h.keys().filter((k) => k.startsWith("-l")).length, 1);
	assert.equal(h.keys().filter((k) => k === "Enter").length, 1);
});

test("起こし: 成功した送信どうしは 60 秒あける", async () => {
	const h = wakeSetup();
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.sup.requestWake("w", "queued #4");
	h.advance(30_000);
	await h.sup.wakeTick();
	assert.equal(h.keys().length, 2);
	h.advance(31_000);
	await h.sup.wakeTick();
	assert.equal(h.keys().length, 4);
});

test("起こし: 送信後に入力欄へコマンドが残っていれば Enter を 1 回だけ足す", async () => {
	// 判定 2 回 + 直前 1 回は空、確認で残っている
	const h = wakeSetup({ panes: [IDLE, IDLE, IDLE, `x\n❯ ${WAKE}`, `x\n❯ ${WAKE}`] });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter", "Enter"]);
	assert.equal(h.skipped.length, 1, "それでも残れば journal に残す");
});

test("起こし: -l が失敗したら pending を残し、60 秒以内でも次の tick で最初から再試行する", async () => {
	const h = wakeSetup({ failFlags: new Set(["-l"]) });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`]);
	h.state.fail.clear();
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, `-l ${WAKE}`, "Enter"]);
});

test("起こし: -l 成功・Enter 失敗なら次は Enter だけ再送し、入力欄が別の文字なら諦める", async () => {
	const h = wakeSetup({ failFlags: new Set(["Enter"]) });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	h.state.fail.clear();
	h.state.panes = [`x\n❯ ${WAKE}`, `x\n❯ ${WAKE}`, `x\n❯ ${WAKE}`, IDLE];
	h.state.i = 0;
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter", "Enter"], "-l は再送しない");
	await h.sup.wakeTick();
	assert.equal(h.keys().length, 3, "pending はクリア済み");

	const human = wakeSetup({ failFlags: new Set(["Enter"]) });
	human.sup.requestWake("w", "dispatch");
	await human.sup.wakeTick();
	human.state.fail.clear();
	human.state.panes = ["x\n❯ 人の入力"];
	human.state.i = 0;
	await human.sup.wakeTick();
	assert.equal(human.keys().length, 2, "人の入力には送らない");
	human.state.panes = [IDLE];
	human.state.i = 0;
	await human.sup.wakeTick();
	assert.deepEqual(human.keys().slice(2), [`-l ${WAKE}`, "Enter"], "enterOnly 解除後は通常判定");
});

test("起こし: 判定のあと送信直前に画面が変わったら送らず pending を残す", async () => {
	for (const last of ["esc to interrupt\n❯ ", "❯ 入力", "Do you want to proceed?\n❯ ", null]) {
		const h = wakeSetup({ panes: [IDLE, IDLE, last, IDLE] });
		h.sup.requestWake("w", "dispatch");
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [], String(last));
		h.state.panes = [IDLE];
		h.state.i = 0;
		await h.sup.wakeTick();
		assert.equal(h.keys().length, 2);
	}
});

test("起こし: wakeTick は spawn・checkStuck を通さず、tick 中・実行中は何もしない", async () => {
	const calls: string[][] = [];
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => [{ name: "w", cwd: "/c", command: "claude", initialPrompt: "", wake: { enabled: true } }],
		tmux: async (args) => {
			calls.push(args);
			return { ok: true, stdout: args[0] === "list-windows" ? "" : "Do you want to proceed?" };
		},
		isLive: () => true,
		notify: () => {},
	});
	sup.requestWake("w", "dispatch");
	await sup.wakeTick();
	assert.ok(!calls.some((c) => c[0] === "new-window" || c[0] === "new-session"));
	assert.ok(!calls.some((c) => c[0] === "capture-pane"), "ウィンドウが無ければ画面も見ない");
	const h = wakeSetup();
	h.sup.requestWake("w", "dispatch");
	const running = h.sup.wakeTick();
	await h.sup.wakeTick(); // 自身が実行中なら戻る
	await running;
	assert.equal(h.keys().filter((k) => k.startsWith("-l")).length, 1);
});

test("起こし: refreshing 中・needsPrompt 中は送らない", async () => {
	const h = wakeSetup();
	h.sup.requestWake("w", "dispatch");
	(h.sup as unknown as { st(n: string): { refreshing: boolean } }).st("w").refreshing = true;
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), []);
	const p = wakeSetup();
	p.sup.requestWake("w", "dispatch");
	(p.sup as unknown as { st(n: string): { needsPrompt: boolean } }).st("w").needsPrompt = true;
	await p.sup.wakeTick();
	assert.deepEqual(p.keys(), []);
});

test("起こし: 判定中に refreshing が立ったら（再確認で）送らない", async () => {
	let sup: { st(n: string): { refreshing: boolean } } | undefined;
	const h = wakeSetup({
		onWait: () => {
			if (sup) sup.st("w").refreshing = true;
		},
	});
	sup = h.sup as unknown as { st(n: string): { refreshing: boolean } };
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), []);
});

test("整理: 判定の await 中に起こしが送信を始めたら /clear を送らず見送る", async () => {
	let sup: { st(n: string): { wake: { sending: boolean } } } | undefined;
	const h = refreshSetup({
		worker: true,
		onReadTranscript: () => {
			if (sup) sup.st("worker").wake.sending = true;
		},
	});
	sup = h.sup as unknown as { st(n: string): { wake: { sending: boolean } } };
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), []);
	assert.deepEqual(h.phases, []);
});

test("起こし: onRegistered は起動した worker では pending を消し、既存の worker では reconnect を積む（即送らない）", async () => {
	const started = wakeSetup();
	const internal = started.sup as unknown as { st(n: string): { needsPrompt: boolean } };
	started.sup.requestWake("w", "outbox");
	internal.st("w").needsPrompt = true;
	await started.sup.onRegistered("w");
	assert.deepEqual(started.keys(), ["-l /other-prompt", "Enter"]);
	await started.sup.wakeTick();
	assert.equal(started.keys().length, 2, "pending はクリア済みで二重に送らない");

	const existing = wakeSetup();
	await existing.sup.onRegistered("w");
	assert.deepEqual(existing.keys(), [], "即送らない");
	await existing.sup.tick();
	assert.deepEqual(existing.keys(), [`-l ${WAKE}`, "Enter"], "次の tick が拾う");

	const refreshing = wakeSetup();
	(refreshing.sup as unknown as { st(n: string): { refreshing: boolean } }).st("w").refreshing = true;
	await refreshing.sup.onRegistered("w");
	(refreshing.sup as unknown as { st(n: string): { refreshing: boolean } }).st("w").refreshing = false;
	await refreshing.sup.tick();
	assert.deepEqual(refreshing.keys(), [], "refresh 中の再接続は積まない");
});

test("起こし: 判定中に onRegistered が初期プロンプトを入れ始めても WAKE_PROMPT は送らない", async () => {
	const h = wakeSetup();
	const internal = h.sup as unknown as { st(n: string): { needsPrompt: boolean }; o: { wait: () => Promise<void> } };
	let registering: Promise<void> | null = null;
	internal.o.wait = async () => {
		if (registering) return;
		// probe の待ち中に engine が再接続を受けて初期プロンプトの投入を始める
		internal.st("w").needsPrompt = true;
		registering = h.sup.onRegistered("w");
	};
	h.sup.requestWake("w", "outbox");
	await h.sup.wakeTick();
	await registering;
	assert.deepEqual(h.keys(), ["-l /other-prompt", "Enter"], "初期プロンプト 1 回分だけ");
});

test("起こし: 送る文字列は定数のみで、reason や initialPrompt は入らない", async () => {
	const h = wakeSetup();
	h.sup.requestWake("w", "回答 A-1\nrm -rf /; $(evil)");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	assert.ok(!h.calls.flat().some((a) => a.includes("evil") || a.includes("other-prompt")));
});

// --- 使用量の上限（検出・エピソード・一括再起動） ---
const LIMIT_PANE = "作業\n\nClaude usage limit reached. Your limit will reset at 3pm\n";

function limitSetup(names: string[], extra: { limit?: WorkerLimit; wake?: boolean } = {}) {
	const panes = new Map<string, string>(names.map((n) => [n, ""]));
	const calls: string[][] = [];
	const limits: LimitedEntry[][] = [];
	const gaveUps: { names: string[]; attempts: number }[] = [];
	const live = new Set(names);
	let targets: SessionTarget[] = names.map((name) => ({
		name,
		cwd: `/w/${name}`,
		command: "claude",
		initialPrompt: "",
		...(extra.wake ? { wake: { enabled: true as const } } : {}),
	}));
	const captureFails = new Set<string>();
	const sup = new Supervisor({
		tmuxSession: "dle",
		targets: () => targets,
		tmux: async (args) => {
			calls.push(args);
			const win = (args[args.indexOf("-t") + 1] ?? "").split(":dle-")[1] ?? "";
			if (args[0] === "capture-pane")
				return captureFails.has(win) ? { ok: false, stdout: "" } : { ok: true, stdout: panes.get(win) ?? "" };
			if (args[0] === "list-windows") return { ok: true, stdout: names.map((n) => `dle-${n}`).join("\n") };
			return { ok: true, stdout: "" };
		},
		isLive: (n) => live.has(n),
		notify: () => {},
		now: () => 0,
		onLimit: (e) => limits.push(e),
		onLimitGaveUp: (e) => gaveUps.push(e),
		limit: extra.limit,
	});
	return {
		sup,
		panes,
		calls,
		limits,
		gaveUps,
		live,
		captureFails,
		setTargets: (f: (t: SessionTarget[]) => SessionTarget[]) => {
			targets = f(targets);
		},
	};
}
const kills = (calls: string[][]) => calls.filter((c) => c[0] === "kill-window").map((c) => c[2]);

test("上限画面で onLimit は1回だけ呼ばれ、同じ画面の次の tick では呼ばれない", async () => {
	const h = limitSetup(["a"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(h.limits.length, 1);
	assert.deepEqual(h.limits[0], [{ name: "a", since: 0, resetText: "3pm" }]);
	assert.deepEqual(h.sup.limitedNames(), ["a"]);
});

test("同じ tick で2 worker が上限なら1回の呼び出しに2件入る", async () => {
	const h = limitSetup(["a", "b"]);
	h.panes.set("a", LIMIT_PANE);
	h.panes.set("b", LIMIT_PANE);
	await h.sup.tick();
	assert.equal(h.limits.length, 1);
	assert.deepEqual(h.limits[0]?.map((e) => e.name).sort(), ["a", "b"]);
});

test("別の tick に2台目が上限になっても再通知しないが、limitedNames には入る", async () => {
	const h = limitSetup(["a", "b"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	h.panes.set("b", LIMIT_PANE);
	await h.sup.tick();
	assert.equal(h.limits.length, 1);
	assert.deepEqual(h.sup.limitedNames().sort(), ["a", "b"]);
});

test("1回の不一致では解除されず、2回連続で解除。全員解除でエピソードが終わり再検出で再通知する", async () => {
	const h = limitSetup(["a", "b"]);
	h.panes.set("a", LIMIT_PANE);
	h.panes.set("b", LIMIT_PANE);
	await h.sup.tick();
	h.panes.set("a", "");
	await h.sup.tick(); // a: 不一致1回目
	assert.deepEqual(h.sup.limitedNames().sort(), ["a", "b"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick(); // 一致が挟まり 0 に戻る
	h.panes.set("a", "");
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames().sort(), ["a", "b"]);
	await h.sup.tick(); // 2回連続で解除
	assert.deepEqual(h.sup.limitedNames(), ["b"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick(); // b がまだ limited なので再通知しない
	assert.equal(h.limits.length, 1);
	h.panes.set("a", "");
	h.panes.set("b", "");
	await h.sup.tick();
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	assert.equal(h.limits.length, 2);
});

test("capture 失敗では状態が変わらず、channel が切れたら limited が解除される", async () => {
	const h = limitSetup(["a"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	h.captureFails.add("a");
	await h.sup.tick();
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), ["a"]);
	h.live.delete("a");
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
});

test("limit を渡さなくても検出が動き、undefined の明示も既定値、カスタム patterns が使われる", async () => {
	const a = limitSetup(["a"], { limit: undefined });
	a.panes.set("a", LIMIT_PANE);
	await a.sup.tick();
	assert.equal(a.limits.length, 1);
	const b = limitSetup(["a"], { limit: { ...DEFAULT_WORKER_LIMIT, patterns: ["^上限です"], resetPatterns: [] } });
	b.panes.set("a", LIMIT_PANE);
	await b.sup.tick();
	assert.equal(b.limits.length, 0);
	b.panes.set("a", "上限です\n");
	await b.sup.tick();
	assert.equal(b.limits.length, 1);
});

test("limit.enabled=false なら capture も通知もしない", async () => {
	const h = limitSetup(["a"], {
		limit: { ...DEFAULT_WORKER_LIMIT, enabled: false, patterns: ["^x"], resetPatterns: [] },
	});
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	// checkStuck の capture は従来どおり1回。上限用の追加の capture はしない
	assert.equal(h.calls.filter((c) => c[0] === "capture-pane").length, 1);
	assert.equal(h.limits.length, 0);
});

test("limited の worker でも、limit の要求なら wake の send-keys は上限なしのときと同じように送られる", async () => {
	const h = wakeSetup({ panes: [`${LIMIT_WAKE}`] });
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), ["w"]); // 実際に上限として検出されている
	h.advance(30 * MIN);
	await h.sup.tick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
});

test("対象から外れた・startupError の付いた slot は limited が解除され、エピソードが終わる", async () => {
	const h = limitSetup(["a", "b"]);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	assert.equal(h.limits.length, 1);
	h.setTargets((ts) => ts.filter((t) => t.name !== "a")); // project_set_active で外れた
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	h.setTargets((ts) => [...ts, { name: "a", cwd: "/w/a", command: "claude", initialPrompt: "" }]);
	h.panes.set("a", "");
	h.panes.set("b", LIMIT_PANE); // 別の worker が上限になったら、新しいエピソードとして通知される
	await h.sup.tick();
	assert.equal(h.limits.length, 2);
	h.setTargets((ts) => ts.map((t) => (t.name === "b" ? { ...t, startupError: "壊れた設定" } : t)));
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	const r = await h.sup.restartMany("limited", []);
	assert.deepEqual(r.restarted, []);
	assert.deepEqual(kills(h.calls), []);
});

test("restartMany(limited) は limited だけ、all は except を除く全てを1件ずつ kill-window する", async () => {
	const h = limitSetup(["a", "b", "c"]);
	h.panes.set("b", LIMIT_PANE);
	await h.sup.tick();
	assert.deepEqual((await h.sup.restartMany("limited", [])).restarted, ["b"]);
	assert.deepEqual(kills(h.calls), ["dle:dle-b"]);
	const r = await h.sup.restartMany("all", ["a"]);
	assert.deepEqual(r.restarted, ["b", "c"]);
	assert.deepEqual(kills(h.calls), ["dle:dle-b", "dle:dle-b", "dle:dle-c"]);
});

test("存在しない except 名はエラーで、何も kill しない", async () => {
	const h = limitSetup(["a"]);
	await assert.rejects(h.sup.restartMany("all", ["typo"]), /typo/);
	assert.deepEqual(kills(h.calls), []);
});

test("refreshing / wake.sending / promptPending の slot は kill せず skipped に入る", async () => {
	const h = limitSetup(["a", "b", "c", "d"]);
	await h.sup.tick();
	const slots = h.sup as unknown as {
		state: Map<string, { refreshing: boolean; promptPending: boolean; wake: { sending: boolean } }>;
	};
	const st = (n: string) => slots.state.get(n) as NonNullable<ReturnType<typeof slots.state.get>>;
	st("a").refreshing = true;
	st("b").wake.sending = true;
	st("c").promptPending = true;
	const r = await h.sup.restartMany("all", []);
	assert.deepEqual(r.restarted, ["d"]);
	assert.deepEqual(r.skipped.map((s) => s.name).sort(), ["a", "b", "c"]);
	assert.deepEqual(kills(h.calls), ["dle:dle-d"]);
});

test("--limited で対象が0件でも正常に終わる", async () => {
	const h = limitSetup(["a"]);
	await h.sup.tick();
	assert.deepEqual(await h.sup.restartMany("limited", []), { restarted: [], skipped: [] });
});

// --- 上限中の自動の起こし（#36） ---
const MIN = 60_000;
const LIMIT_WAKE = "Claude usage limit reached. Your limit will reset at 3pm\n❯ ";
// 起こした後の画面: 入力のエコーと応答が除外され、上限の行が検出されない（作業中でもない）
const AFTER_WAKE = "> /discord-loop-engine:issue-loop\n  ⎿ Claude usage limit reached\n❯ ";

type WakeHarness = ReturnType<typeof wakeSetup>;
interface LimitSlot {
	limitAttempts: number;
	limitGaveUp: boolean;
	refreshing: boolean;
	promptPending: boolean;
	wake: { reasons: Map<string, unknown>; enterOnly: boolean; sending: boolean };
}
const wakeState = (h: WakeHarness) =>
	(h.sup as unknown as { state: Map<string, LimitSlot> }).state.get("w") as LimitSlot;

test("上限の起こし: 検出から 29 分では送らず、30 分で WAKE_PROMPT と Enter を 1 回送る", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(29 * MIN);
	await h.sup.tick();
	assert.deepEqual(h.keys(), []);
	h.advance(1 * MIN);
	await h.sup.tick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	await h.sup.tick();
	assert.equal(h.keys().length, 2);
});

test("上限の起こし: 30→60→120→240→480 分の倍々で 5 回送り、あきらめ通知は 1 回、その後は送らない。onLimit は増えない", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	const sentAt: number[] = [];
	let sent = 0;
	for (let m = 1; m <= 1100; m++) {
		h.advance(MIN);
		await h.sup.tick();
		if (h.keys().length / 2 > sent) {
			sent = h.keys().length / 2;
			sentAt.push(m);
		}
	}
	assert.deepEqual(sentAt, [30, 90, 210, 450, 930]);
	assert.equal(h.gaveUps.length, 1);
	assert.deepEqual(h.gaveUps[0], { names: ["w"], attempts: 5 });
	assert.equal(h.limits.length, 1);
});

test("上限の起こし: 最後の送信から 90 秒未満ではあきらめない", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeMaxAttempts: 1 } });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	assert.equal(h.keys().length, 2);
	h.advance(60_000);
	await h.sup.tick();
	assert.equal(h.gaveUps.length, 0);
	h.advance(30_000);
	await h.sup.tick();
	assert.equal(h.gaveUps.length, 1);
});

test("上限の起こし: wakeMaxAttempts=0 では起こしもあきらめ通知も無い。wake 未設定の target も同様", async () => {
	for (const o of [{ limit: { wakeMaxAttempts: 0 } }, { wake: false }]) {
		const h = wakeSetup({ panes: [LIMIT_WAKE], ...o });
		await h.sup.tick();
		for (let m = 0; m < 20; m++) {
			h.advance(60 * MIN);
			await h.sup.tick();
		}
		assert.deepEqual(h.keys(), []);
		assert.equal(h.gaveUps.length, 0);
		assert.deepEqual(h.sup.limitedNames(), ["w"]);
	}
});

test("上限の起こし(F1): 起こし後に上限行が見えず作業中でもない画面は不一致と数えず、attempts を保つ", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	assert.equal(wakeState(h).limitAttempts, 1);
	h.state.panes = [AFTER_WAKE];
	h.state.i = 0;
	for (let i = 0; i < 6; i++) {
		h.advance(10_000);
		await h.sup.tick();
	}
	assert.deepEqual(h.sup.limitedNames(), ["w"]);
	assert.equal(wakeState(h).limitAttempts, 1);
	assert.equal(h.limits.length, 1);
	// 上限行が見えない間も 2 回目の起こしは来る（30→60 分）
	h.advance(60 * MIN);
	await h.sup.tick();
	assert.equal(wakeState(h).limitAttempts, 2);
	assert.equal(h.keys().length, 4);
});

test("上限の起こし(F1): 上限行が見えない画面でも、回数を使い切ればあきらめ通知が 1 回出る", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeMaxAttempts: 1 } });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	h.state.panes = [AFTER_WAKE];
	h.state.i = 0;
	for (let i = 0; i < 12; i++) {
		h.advance(10_000);
		await h.sup.tick();
	}
	assert.equal(h.gaveUps.length, 1);
	assert.deepEqual(h.sup.limitedNames(), ["w"]);
});

test("上限の起こし(F1): 不一致の連続は idle の tick で巻き戻されず、作業中の画面 2 回で解除される", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	const work = "✻ 作業中 (esc to interrupt)\n";
	for (const p of [work, AFTER_WAKE, work]) {
		h.state.panes = [p];
		h.state.i = 0;
		h.advance(10_000);
		await h.sup.tick();
	}
	assert.deepEqual(h.sup.limitedNames(), []);
});

test("上限の起こし(F1): 作業中の印は末尾だけで見る。上のほうの古い表示は数えない", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	const old = `✻ (esc to interrupt)\n${"\n行\n".repeat(20)}${AFTER_WAKE}`;
	h.state.panes = [old];
	h.state.i = 0;
	for (let i = 0; i < 6; i++) {
		h.advance(10_000);
		await h.sup.tick();
	}
	assert.deepEqual(h.sup.limitedNames(), ["w"]);
});

test("上限の起こし: wakeMaxAttempts=0 なら limited でも dispatch の起こしは従来どおり送る", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeMaxAttempts: 0 } });
	await h.sup.tick();
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
});

test("上限の起こし: wakeMaxAttempts=0 では dispatch の起こしの後も、上限でない画面 2 回で解除される", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeMaxAttempts: 0 } });
	await h.sup.tick();
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.panes = [IDLE];
	h.state.i = 0;
	for (let i = 0; i < 2; i++) {
		h.advance(10_000);
		await h.sup.tick();
	}
	assert.deepEqual(h.sup.limitedNames(), []);
});

test("上限の起こし(F1): 作業中の画面で不一致が 2 連続すると解除され、次の上限は新しいエピソードになる", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	h.state.panes = ["✻ 作業中 (esc to interrupt)\n"];
	h.state.i = 0;
	h.advance(10_000);
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), ["w"]); // 1 回目
	h.advance(10_000);
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	h.state.panes = [LIMIT_WAKE];
	h.state.i = 0;
	h.advance(10_000);
	await h.sup.tick();
	assert.equal(h.limits.length, 2);
	assert.equal(wakeState(h).limitAttempts, 0);
});

test("上限の起こし(F1): attempts=0 の間は作業中でなくても 2 連続不一致で解除される", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.state.panes = ["何もない画面\n"];
	h.state.i = 0;
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), ["w"]);
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
});

test("上限の起こし(F2): limited の間は limit 以外の理由では送らず積んだまま、limit の起こしで 1 回にまとまる", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	await h.sup.tick();
	assert.deepEqual(h.keys(), []);
	assert.deepEqual([...wakeState(h).wake.reasons.keys()], ["dispatch"]);
	assert.equal(wakeState(h).wake.sending, false);
	h.advance(30 * MIN);
	await h.sup.tick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	assert.deepEqual([...wakeState(h).wake.reasons.keys()], []);
	assert.equal(wakeState(h).limitAttempts, 1);
});

test("上限の起こし(F2): あきらめた後は dispatch が来ても送らない。上限でなければ従来どおり送る", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeMaxAttempts: 1 } });
	await h.sup.tick();
	h.advance(30 * MIN);
	await h.sup.tick();
	h.advance(2 * MIN);
	await h.sup.tick();
	assert.equal(wakeState(h).limitGaveUp, true);
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.advance(5 * MIN);
	await h.sup.tick();
	assert.equal(h.keys().length, 2);
	const g = wakeSetup();
	g.sup.requestWake("w", "dispatch");
	await g.sup.wakeTick();
	assert.equal(g.keys().length, 2);
});

test("上限の起こし(F2): enterOnly の Enter 再送は limited でも通る", async () => {
	const h = wakeSetup({ panes: [`Claude usage limit reached\n❯ ${WAKE}`] });
	await h.sup.tick();
	h.sup.requestWake("w", "limit");
	wakeState(h).wake.enterOnly = true;
	await h.sup.wakeTick();
	assert.equal(h.keys()[0], "Enter"); // limited でも -l なしの Enter が通る（verifyWake が足す分は後続）
	assert.ok(!h.keys().some((k) => k.startsWith("-l")));
});

test("上限の起こし: clearLimit で積んだ limit の要求が消える", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE] });
	await h.sup.tick();
	h.advance(30 * MIN);
	wakeState(h).refreshing = true; // 送れないので limit の要求が積まれたまま残る
	await h.sup.tick();
	assert.deepEqual([...wakeState(h).wake.reasons.keys()], ["limit"]);
	h.state.live = false; // channel 切断で解除
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	assert.deepEqual([...wakeState(h).wake.reasons.keys()], []);
});

test("上限の起こし: refreshing / promptPending の間は送らず回数も進まず、解消後に 1 回送る", async () => {
	for (const key of ["refreshing", "promptPending"] as const) {
		const h = wakeSetup({ panes: [LIMIT_WAKE] });
		await h.sup.tick();
		h.advance(30 * MIN);
		wakeState(h)[key] = true;
		await h.sup.tick();
		await h.sup.tick();
		assert.deepEqual(h.keys(), [], key);
		assert.equal(wakeState(h).limitAttempts, 0);
		wakeState(h)[key] = false;
		h.advance(MIN);
		await h.sup.tick();
		assert.equal(h.keys().length, 2, key);
		assert.equal(wakeState(h).limitAttempts, 1);
	}
});

test("上限の起こし: idle でない・入力欄が空でないときは送らず回数も進まない", async () => {
	const typing = wakeSetup({ panes: [LIMIT_WAKE] });
	await typing.sup.tick();
	typing.state.panes = ["Claude usage limit reached\n❯ 入力途中"];
	typing.state.i = 0;
	typing.advance(30 * MIN);
	await typing.sup.tick();
	assert.deepEqual(typing.keys(), []);
	assert.equal(wakeState(typing).limitAttempts, 0);
	const busy = wakeSetup({ panes: [LIMIT_WAKE], status: "busy" });
	await busy.sup.tick();
	busy.advance(30 * MIN);
	await busy.sup.tick();
	assert.deepEqual(busy.keys(), []);
	assert.equal(wakeState(busy).limitAttempts, 0);
});

test("上限の起こし: wakeMinIntervalMs（60 秒）内の連続した送信は間引かれる", async () => {
	const h = wakeSetup({ panes: [LIMIT_WAKE], limit: { wakeIntervalMinutes: 0.5 } }); // 30 秒
	await h.sup.tick();
	h.advance(30_000);
	await h.sup.tick();
	assert.equal(h.keys().length, 2);
	h.advance(59_000); // 次の待ちは 60 秒なので 89 秒後まで要求されない
	await h.sup.tick();
	assert.equal(h.keys().length, 2);
});

test("上限の起こし: 上限中は maybeRefresh が /clear を送らず、解除後は従来どおり送る", async () => {
	const base = refreshSetup({ worker: true });
	await base.sup.tick();
	base.advance();
	await base.sup.tick();
	assert.deepEqual(base.typed()[0], "/clear");
	const h = refreshSetup({ worker: true, pane: LIMIT_WAKE });
	await h.sup.tick();
	h.advance();
	await h.sup.tick();
	assert.deepEqual(h.typed(), []);
});

test("上限の起こし: N worker が同じ tick であきらめても通知は 1 回。遅れてあきらめても増えず、新しいエピソードでは再び 1 回", async () => {
	const h = limitSetup(["a", "b", "c"], { wake: true });
	const slots = h.sup as unknown as {
		state: Map<string, { limitAttempts: number; limitLastWakeAt: number | null }>;
	};
	const giveUp = (n: string) => {
		const s = slots.state.get(n);
		if (s) {
			s.limitAttempts = 5;
			s.limitLastWakeAt = -1_000_000;
		}
	};
	h.panes.set("a", LIMIT_PANE);
	h.panes.set("b", LIMIT_PANE);
	await h.sup.tick();
	giveUp("a");
	giveUp("b");
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(h.gaveUps.length, 1);
	assert.deepEqual(h.gaveUps[0]?.names.sort(), ["a", "b"]);
	h.panes.set("c", LIMIT_PANE);
	await h.sup.tick();
	giveUp("c");
	await h.sup.tick();
	assert.equal(h.gaveUps.length, 1);
	assert.equal(h.limits.length, 1);
	// 起こした後（attempts>0）は作業中の画面でだけ不一致と数える
	for (const n of ["a", "b", "c"]) h.panes.set(n, "✻ 作業中 (esc to interrupt)\n");
	await h.sup.tick();
	await h.sup.tick();
	assert.deepEqual(h.sup.limitedNames(), []);
	h.panes.set("a", LIMIT_PANE);
	await h.sup.tick();
	giveUp("a");
	await h.sup.tick();
	assert.equal(h.gaveUps.length, 2);
	assert.equal(h.limits.length, 2);
});

test("150kの量・画面fallback境界は実判定とpressureが一致する", async () => {
	const settings = { maxTokens: 150000, maxEvents: 0, contextPercent: 15 };
	for (const tokens of [149999, 150000, 150001]) {
		const h = refreshSetup({ worker: true, maxTokens: settings.maxTokens, tokens });
		await h.sup.tick();
		h.advance();
		await h.sup.tick();
		assert.equal(h.typed().includes("/clear"), pressure(settings, tokens, null, null, 0).overThreshold);
	}
	for (const [label, tokens] of [
		["149.9", 149900],
		["150", 150000],
	] as const) {
		const h = refreshSetup({ worker: true, maxTokens: 150000, tokens: null, pane: `~${label}k uncached\n❯ ` });
		await h.sup.tick();
		h.advance();
		await h.sup.tick();
		assert.equal(h.typed().includes("/clear"), pressure(settings, null, tokens, null, 0).overThreshold);
	}
});

test("量を読む間に実入力や確認画面が出たらclear直前の再確認で拒否する", async () => {
	for (const pane of ["❯ typed", "Do you want to proceed?\n❯ ", "esc to interrupt\n❯ "]) {
		const options = {
			worker: true,
			pane: "history\n❯ ",
			onReadTranscript: () => {
				options.pane = pane;
			},
		};
		const h = refreshSetup(options);
		await h.sup.tick();
		h.advance();
		await h.sup.tick();
		assert.deepEqual(h.typed(), []);
	}
});

test("送信前にsessionの状態・cwd・画面安定性・取得可否が変わってもclearしない", async () => {
	for (const patch of [
		{ status: "busy" },
		{ cwd: "/another" },
		{ pane: "changed history\n❯ " },
		{ failCommand: "capture-pane" },
	]) {
		const options: Parameters<typeof refreshSetup>[0] = {
			worker: true,
			onReadTranscript: () => Object.assign(options, patch),
		};
		const h = refreshSetup(options);
		await h.sup.tick();
		h.advance();
		await h.sup.tick();
		assert.deepEqual(h.typed(), []);
	}
});

test("期限切れの周期だけを取り消し、入力後に入ったイベントは次へ残す", async () => {
	for (let trial = 0; trial < 3; trial++) {
		let expired = false;
		let added = false;
		const h = wakeSetup({
			onWait: () => {
				expired = true;
			},
			onSend: (key) => {
				if (key !== "-l" || added) return;
				added = true;
				h.sup.requestWake("w", "dispatch");
			},
		});
		h.sup.requestWake("w", "periodic", {
			decisionId: "stale",
			isCurrent: () => !expired,
			beforeInput: assert.fail,
			deferred: () => {},
		});
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), []);
		h.sup.requestWake("w", "dispatch");
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
		h.advance(60_000);
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter", `-l ${WAKE}`, "Enter"]);
	}
});

test("期限切れの Enter-only は固定入力を残し、同じ入力は次の有効なイベントでだけ再送できる", async () => {
	for (let trial = 0; trial < 3; trial++) {
		const h = wakeSetup({ failFlags: new Set(["Enter"]) });
		let valid = true;
		h.sup.requestWake("w", "periodic", {
			decisionId: "stale",
			isCurrent: () => valid,
			beforeInput: () => {},
			deferred: () => {},
		});
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
		valid = false;
		h.state.fail.clear();
		h.state.i = 0;
		h.state.panes = [`❯ ${WAKE}`, `❯ ${WAKE}`, `❯ ${WAKE}`, IDLE];
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
		assert.match(h.skipped[0] ?? "", /期限切れ/);
		h.sup.requestWake("w", "dispatch");
		await h.sup.wakeTick();
		assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter", "Enter"]);
	}
});

function codexRequest() {
	const log: string[] = [];
	let current = true;
	return {
		log,
		stop: () => {
			current = false;
		},
		request: {
			isCurrent: () => current,
			sent: (id?: string) => log.push(`sent:${id ?? ""}`),
			deferred: (d: string) => log.push(`deferred:${d}`),
		},
	};
}

test("Codex 終了の起床: idle・空の入力欄なら固定コマンドと Enter を 1 回送り、sendId を結果に渡す", async () => {
	const h = wakeSetup();
	h.sup.observeWake(() => "boot-s1");
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	assert.deepEqual(c.log, ["sent:boot-s1"]);
	await h.sup.wakeTarget("w");
	assert.equal(h.keys().length, 2, "送信後は要求が残らない");
});

test("Codex 終了の起床: 入力欄に文字がある・作業中・確認画面では send-keys を 1 回も送らず、見送り理由を返す", async () => {
	for (const [pane, detail] of [
		["会話\n❯ 書きかけ", "input"],
		["esc to interrupt\n❯ ", "busy"],
		["Do you want to proceed?\n❯ ", "permission"],
	] as const) {
		const h = wakeSetup({ panes: [pane, pane, pane] });
		const c = codexRequest();
		h.sup.requestCodexWake("w", c.request);
		await h.sup.wakeTarget("w");
		assert.deepEqual(h.keys(), [], pane);
		assert.deepEqual(c.log, [`deferred:${detail}`], pane);
	}
});

test("Codex 終了の起床: 再接続前・wake 未設定・無効になった要求では送らない。上限中は limit で見送る", async () => {
	const off = wakeSetup({ wake: false });
	const c0 = codexRequest();
	off.sup.requestCodexWake("w", c0.request);
	await off.sup.wakeTarget("w");
	assert.deepEqual(off.keys(), []);
	assert.deepEqual(c0.log, []);
	const dead = wakeSetup({ live: false });
	const c1 = codexRequest();
	dead.sup.requestCodexWake("w", c1.request);
	await dead.sup.wakeTarget("w");
	assert.deepEqual(dead.keys(), []);
	assert.deepEqual(c1.log, ["deferred:offline"]);
	const stale = wakeSetup();
	const c2 = codexRequest();
	stale.sup.requestCodexWake("w", c2.request);
	c2.stop();
	await stale.sup.wakeTarget("w");
	assert.deepEqual(stale.keys(), []);
	assert.deepEqual(c2.log, []);
});

test("Codex 終了の起床: 周期・回答など他の理由の追い出し枠とは別に保持される", async () => {
	const h = wakeSetup({ panes: ["❯ 入力中", "❯ 入力中", "❯ 入力中"] });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	for (let i = 0; i < 20; i++) h.sup.requestWake("w", `回答 A-${i}`);
	await h.sup.wakeTick();
	h.state.panes = [IDLE];
	h.state.i = 0;
	await h.sup.wakeTarget("w");
	assert.ok(c.log.includes("sent:"), "他の理由が 10 件を超えても Codex の要求は残る");
});

// --- 入力欄の淡色の候補（ゴースト）だけのときは起こす（#110） -----------------------------------
const GHOST_RULE = `\x1b[38;5;244m${"─".repeat(120)}`;
const ghostRow = (body = WAKE) => `\x1b[39m❯\u00A0\x1b[2m${body}\x1b[0m`;
const ghostScreen = (row: string, tail: string[] = ["  ? for shortcuts"]) =>
	`${["会話の履歴", GHOST_RULE, row, GHOST_RULE, ...tail].join("\n")}\n`;
// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR を除くのに ESC が要る
const plainScreen = (styled: string) => styled.replace(/\x1b\[[\d;]*m/g, "");
const GHOST = ghostScreen(ghostRow());
const GHOST_PLAIN = plainScreen(GHOST);

test("起こし(ゴースト): Codex 終了の起床は、入力欄が淡色の候補だけなら送る", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST] });
	const c = codexRequest();
	h.sup.observeWake(() => "boot-s1");
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	assert.deepEqual(c.log, ["sent:boot-s1"]);
});

test("起こし(ゴースト): 周期（work-wake）の要求も、淡色の候補だけなら送る", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST] });
	h.sup.requestWake("w", "periodic", {
		decisionId: "d",
		isCurrent: () => true,
		beforeInput: () => {},
		deferred: assert.fail,
	});
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
});

test("起こし(ゴースト): 実入力に dim の補完が続く画面は人の入力として送らない", async () => {
	const styled = ghostScreen("\x1b[39m❯\u00A0/disc\x1b[2mord-loop-engine:issue-loop\x1b[0m");
	const h = wakeSetup({ panes: [plainScreen(styled)], styled: [styled] });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), []);
	assert.deepEqual(c.log, ["deferred:input"]);
});

test("起こし(ゴースト): 淡色の候補だけで idle でないときの見送り理由は input ではなく session-busy", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), []);
	assert.deepEqual(c.log, ["deferred:session-busy"]);
});

test("起こし(ゴースト): 送る直前にゴーストが実入力に変わったら送らない", async () => {
	const real = ghostScreen("\x1b[39m❯\u00A0書きかけ");
	const h = wakeSetup({ panes: [GHOST_PLAIN, GHOST_PLAIN, plainScreen(real)], styled: [GHOST, GHOST, real] });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), []);
	assert.deepEqual(c.log, ["deferred:input"]);
});

test("起こし(ゴースト): Enter だけの再送中にゴーストだけの画面なら、-l から打ち直す", async () => {
	const h = wakeSetup({ failFlags: new Set(["Enter"]) });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	h.state.fail.clear();
	h.state.panes = [GHOST_PLAIN];
	h.state.styled = [GHOST];
	h.state.i = 0;
	const c2 = codexRequest();
	h.sup.requestCodexWake("w", c2.request);
	await h.sup.wakeTarget("w");
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter", `-l ${WAKE}`, "Enter"]);
	assert.equal(c2.log.length, 1);
	assert.match(c2.log[0] ?? "", /^sent:/);
});

test("起こし(ゴースト): 入力行が末尾 15 行目なら起こし、16 行目（末尾 \\n の空要素込み）なら見送る", async () => {
	// 入力行から末尾までの行数（空要素込み）: 区切り線 + 案内行 n 本 + 末尾の空要素
	const screen = (below: number) =>
		ghostScreen(
			ghostRow(),
			Array.from({ length: below }, () => "  案内"),
		);
	const inWindow = screen(12); // 入力行 + 区切り線 1 + 案内 11 + 空要素 1 = 14 行ぶんの下 → 末尾 15 行目
	const outWindow = screen(13);
	for (const [styled, sent] of [
		[inWindow, true],
		[outWindow, false],
	] as const) {
		const h = wakeSetup({ panes: [plainScreen(styled)], styled: [styled] });
		const c = codexRequest();
		h.sup.requestCodexWake("w", c.request);
		await h.sup.wakeTarget("w");
		assert.equal(h.keys().length > 0, sent, `${sent}`);
	}
});

test("起こし(ゴースト): 送信後の画面がゴーストなら Enter を足さず、入力欄に残ったとも知らせない", async () => {
	const h = wakeSetup({ panes: [IDLE, IDLE, IDLE, GHOST_PLAIN], styled: [GHOST] });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	assert.deepEqual(h.keys(), [`-l ${WAKE}`, "Enter"]);
	assert.deepEqual(h.skipped, []);
});

// --- 見送りの原因別ラベルと 15 分通知（#122） ------------------------------------------------
test("見送り理由: 取得失敗・画面が動く・session busy は実際の原因で返す（文字があっても input にしない）", async () => {
	for (const [panes, detail] of [
		[[null], "capture-failed"],
		[["会話\n❯ 書きかけ", "会話 2\n❯ 書きかけ"], "screen-changing"],
	] as const) {
		const h = wakeSetup({ panes: [...panes] });
		const c = codexRequest();
		h.sup.requestCodexWake("w", c.request);
		await h.sup.wakeTarget("w");
		assert.deepEqual(h.keys(), []);
		assert.deepEqual(c.log, [`deferred:${detail}`]);
	}
});

test("見送り通知: 899999ms では通知せず、900000ms で 1 回。同じ状態では増えない", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.mono = 899_999;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 0);
	h.state.mono = 900_000;
	await h.sup.wakeTick();
	assert.deepEqual(h.notices, [
		{ kind: "wake", detail: "session-busy", elapsedMinutes: 15, view: { kind: "ghost", head: WAKE } },
	]);
	h.state.mono = 900_000 + 59 * MIN;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 1);
	assert.deepEqual(h.keys(), []);
});

test("見送り通知: 状態が ghost から real に変わったら再通知し、そこから 60 分で再々通知", async () => {
	const real = ghostScreen("\x1b[39m❯\u00A0書きかけ");
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.mono = 15 * MIN;
	await h.sup.wakeTick();
	h.state.panes = [plainScreen(real)];
	h.state.styled = [real];
	h.state.i = 0;
	h.state.si = 0;
	h.state.mono = 20 * MIN;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 2);
	assert.deepEqual(h.notices[1], {
		kind: "wake",
		detail: "input",
		elapsedMinutes: 20,
		view: { kind: "real", head: "書きかけ" },
	});
	h.state.mono = 80 * MIN - 1;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 2);
	h.state.mono = 80 * MIN;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 3);
});

test("見送り通知: 送信に成功したら計測を捨て、次の見送りは 0 から数える", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.mono = 10 * MIN;
	h.state.status = "idle";
	await h.sup.wakeTick();
	assert.equal(h.keys().length, 2);
	h.state.status = "busy";
	h.sup.requestWake("w", "dispatch");
	h.advance(MIN);
	await h.sup.wakeTick();
	h.state.mono = 20 * MIN;
	await h.sup.wakeTick();
	assert.equal(h.notices.length, 0, "成功で計測が戻っているので、10 分後にはまだ通知しない");
});

test("見送り通知: Codex は試行ごとに要求を外されても、15 分で 1 回通知する", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	const c = codexRequest();
	for (const at of [0, 5 * MIN, 15 * MIN]) {
		h.state.mono = at;
		h.sup.requestCodexWake("w", c.request);
		await h.sup.wakeTarget("w");
		h.sup.cancelCodexWake("w");
	}
	assert.equal(h.notices.length, 1);
	h.state.mono = 16 * MIN;
	await h.sup.tick();
	assert.equal(h.notices.length, 1, "要求が外れている間の tick でも重複しない");
});

test("見送り通知: offline の tick でも、続いている見送りを取りこぼさない", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.live = false;
	h.state.mono = 15 * MIN;
	await h.sup.tick();
	assert.equal(h.notices.length, 1);
});

test("見送り通知: 要求が全て無くなれば通知しない", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	const c = codexRequest();
	h.sup.requestCodexWake("w", c.request);
	await h.sup.wakeTarget("w");
	c.stop();
	h.state.mono = 20 * MIN;
	await h.sup.wakeTarget("w");
	assert.equal(h.notices.length, 0);
});

// --- 開発用 channel の確認（#122） ---------------------------------------------------------
const DEV_KNOWN = "WARNING: Loading development channels\n❯ 1. I am using this for local development\n  2. Exit";
const sends = (calls: string[][]) => calls.filter((c) => c[0] === "send-keys");

async function devSetup(pane: string, windows = ["dle-kishimen-tool"]) {
	const h = setup({ windows, pane });
	return h;
}

test("開発用 channel: 想定外の文言ならキーを送らず、先頭付きで 1 回だけ知らせ、汎用の未接続案内を重ねない", async () => {
	const pane = DEV_KNOWN.replace("❯ 1.", "  1.").replace("  2.", "❯ 2.");
	const h = await devSetup(pane);
	await h.sup.tick();
	await h.sup.tick();
	h.advance(4 * MIN);
	await h.sup.tick();
	assert.deepEqual(sends(h.calls), []);
	assert.equal(h.notices.length, 1);
	assert.equal(h.notices[0]?.kind, "channel");
	assert.match(h.notices[0]?.kind === "channel" ? h.notices[0].head : "", /WARNING: Loading development channels/);
	assert.equal(h.notes.length, 0);
});

test("開発用 channel: 照合できない pane（複数 pane・入力停止・dead・空応答）には送らない", async () => {
	for (const info of ["", "%3\t0\t0\t0\t0\t2", "%3\t1\t0\t0\t0\t1", "%3\t0\t0\t1\t0\t1", "x\t0\t0\t0\t0\t1"]) {
		const h = await devSetup(DEV_KNOWN);
		h.state.paneInfo = info;
		await h.sup.tick();
		assert.deepEqual(sends(h.calls), [], info);
	}
});

test("開発用 channel: 見出しだけ・Exit 選択・履歴の引用では送らない", async () => {
	for (const pane of [
		"WARNING: Loading development channels",
		"❯ 1. I am using this for local development",
		DEV_KNOWN.replace("❯ 1.", "  1.").replace("  2.", "❯ 2."),
		"会話\n> WARNING: Loading development channels の確認に答えて",
	]) {
		const h = await devSetup(pane);
		await h.sup.tick();
		assert.deepEqual(sends(h.calls), [], pane);
	}
});

test("開発用 channel: 送信に失敗したら成功扱いにせず、繰り返さず、人に知らせる", async () => {
	const h = await devSetup(DEV_KNOWN);
	h.state.failEnter = true;
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(sends(h.calls).length, 1);
	assert.deepEqual(
		h.notices.map((n) => (n.kind === "channel" ? n.reason : n.kind)),
		["send-error"],
	);
	assert.equal(h.notes.length, 0);
});

test("開発用 channel: engine 再起動後に引き継いだ窓（起動時刻なし）も、3 分超の未接続を案内する", async () => {
	const h = await devSetup("trust this folder?");
	await h.sup.tick();
	assert.equal(h.notes.length, 0);
	h.advance(4 * MIN);
	await h.sup.tick();
	await h.sup.tick();
	assert.equal(h.notes.length, 1);
});

test("見送り理由: 会話ログが直近なら transcript-recent、実入力＋dim・色付きは input。どれもキー 0", async () => {
	const real = ghostScreen("\x1b[39m❯\u00A0/disc\x1b[2mord-loop-engine:issue-loop\x1b[0m");
	const colored = ghostScreen("\x1b[31m❯\u00A0\x1b[2m候補\x1b[0m");
	for (const [h, detail] of [
		[wakeSetup({ logAge: 1000 }), "transcript-recent"],
		[wakeSetup({ panes: [plainScreen(real)], styled: [real] }), "input"],
		[wakeSetup({ panes: [plainScreen(colored)], styled: [colored] }), "input"],
		[wakeSetup({ panes: ["作業\nesc to interrupt\n❯ 書きかけ"] }), "busy"],
	] as const) {
		const c = codexRequest();
		h.sup.requestCodexWake("w", c.request);
		await h.sup.wakeTarget("w");
		assert.deepEqual(h.keys(), [], detail);
		assert.deepEqual(c.log, [`deferred:${detail}`]);
	}
});

test("見送り通知: wake を付けない target は何も計測せず通知しない（従来どおり）", async () => {
	const h = wakeSetup({ wake: false, panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.mono = 30 * MIN;
	await h.sup.tick();
	assert.equal(h.notices.length, 0);
	assert.deepEqual(h.keys(), []);
});

test("見送り通知: tick と wakeTick を重ねても、通知は 1 回で送信も 0", async () => {
	const h = wakeSetup({ panes: [GHOST_PLAIN], styled: [GHOST], status: "busy" });
	h.sup.requestWake("w", "dispatch");
	await h.sup.wakeTick();
	h.state.mono = 15 * MIN;
	await Promise.all([h.sup.tick(), h.sup.wakeTick(), h.sup.wakeTarget("w")]);
	assert.equal(h.notices.length, 1);
	assert.deepEqual(h.keys(), []);
});
