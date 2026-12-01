import "./isolate.ts";
import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type RefreshDecision, RefreshDiagnostics } from "../src/refresh.ts";
import type { RendererVerifier } from "../src/refresh-prompt.ts";
import { type SessionTarget, Supervisor, type Tmux } from "../src/supervisor.ts";

function fixture(
	options: {
		diagnostics?: boolean;
		pane?: string;
		status?: string;
		activity?: boolean;
		tokens?: number | null;
		sessionMissing?: boolean;
		transcriptMissing?: boolean;
		cwd?: string;
		codex?: string;
		offline?: boolean;
		windowMissing?: boolean;
		disabled?: boolean;
		failObservation?: boolean;
		readTranscript?: () => Promise<never>;
		logRecent?: boolean;
		subagentRecent?: boolean;
		captureFail?: boolean;
		codexFail?: boolean;
		initialState?: Record<string, unknown>;
		observationSession?: string;
		observationFailure?: "throw" | "timeout";
		name?: string;
		tmuxOverride?: (args: string[], cleared: boolean) => ReturnType<Tmux> | undefined;
		diagnosticTmux?: Tmux;
		verifyPlaceholderRenderer?: RendererVerifier;
		onDecision?: (d: RefreshDecision) => void;
		wait?: () => Promise<void>;
		sessionId?: () => string | undefined;
		activityAt?: () => number | undefined;
		sessionLostAfterClear?: boolean;
	} = {},
) {
	let now = 0;
	let cleared = false;
	const decisions: RefreshDecision[] = [];
	const calls: string[][] = [];
	const target: SessionTarget = {
		name: options.name ?? "worker",
		cwd: "/fixture",
		command: "claude",
		initialPrompt: "/loop",
		...(!options.disabled
			? {
					refresh: {
						cwd: "/fixture",
						prompt: "/loop",
						maxTokens: 100000,
						maxEvents: 0,
						contextPercent: 15,
						idleSeconds: 180,
						cooldownMinutes: 30,
						waitForCodex: true,
						codexIgnoreAfterMinutes: 120,
					},
				}
			: {}),
	};
	const sup = new Supervisor({
		tmuxSession: "fixture",
		targets: () => [target],
		isLive: () => !options.offline,
		notify: () => {},
		tmux: async (args) => {
			calls.push(args);
			const override = options.tmuxOverride?.(args, cleared);
			if (override) return override;
			if (args[0] === "list-windows") return { ok: true, stdout: options.windowMissing ? "" : "dle-worker" };
			if (args[0] === "capture-pane") return { ok: !options.captureFail, stdout: options.pane ?? "history\n❯ " };
			if (args[0] === "display-message") return { ok: true, stdout: "123" };
			if (args[0] === "list-panes") return { ok: !options.codexFail, stdout: options.codex ?? "" };
			if (args.includes("/clear")) cleared = true;
			return { ok: true, stdout: "" };
		},
		readSession: async () =>
			options.sessionMissing || (cleared && options.sessionLostAfterClear)
				? null
				: {
						sessionId: options.sessionId?.() ?? (cleared ? "new" : "old"),
						cwd: options.cwd ?? "/fixture",
						status: options.status ?? "idle",
						updatedAt: 0,
					},
		readTranscript:
			options.readTranscript ??
			(async () =>
				options.transcriptMissing
					? null
					: {
							tokens: options.tokens === undefined ? 150000 : options.tokens,
							mtimeMs: options.logRecent ? now : 0,
							subagentMtimeMs: options.subagentRecent ? now : 0,
						}),
		activity: () => ({ events: 0, lastAt: options.activityAt?.() ?? (options.activity ? now : 0) }),
		...(options.observationSession
			? {
					inspectSession: async () => ({
						value: { sessionId: options.observationSession ?? "", cwd: "/fixture", status: "idle", updatedAt: 0 },
						reason: "session-read" as const,
						source: "session-file" as const,
					}),
				}
			: {}),
		now: () => now,
		wait: options.wait ?? (async () => {}),
		promptDelayMs: 0,
		clearConfirmMs: 0,
		...(options.diagnostics === false
			? {}
			: {
					onRefreshDecision: (d: RefreshDecision) => {
						if (options.failObservation) throw new Error("diagnostic failed");
						decisions.push(d);
						options.onDecision?.(d);
					},
					refreshObservationTimeoutMs: 10,
				}),
		...(options.observationFailure
			? {
					diagnosticTmux: async () => {
						if (options.observationFailure === "throw") throw new Error("fixture I/O");
						return new Promise(() => {});
					},
				}
			: {}),
		...(options.diagnosticTmux ? { diagnosticTmux: options.diagnosticTmux } : {}),
		...(options.verifyPlaceholderRenderer ? { verifyPlaceholderRenderer: options.verifyPlaceholderRenderer } : {}),
	});
	const tick = async (time: number) => {
		now = time;
		await sup.tick();
		await sup.flushRefreshDiagnostics();
	};
	const state = () => (sup as unknown as { st(n: string): { codexSince: Map<string, number> } }).st(target.name);
	Object.assign(state(), options.initialState);
	const refresh = async (time: number) => {
		now = time;
		await (sup as unknown as { maybeRefresh(t: SessionTarget): Promise<void> }).maybeRefresh(target);
		await sup.flushRefreshDiagnostics();
	};
	return {
		sup,
		target,
		calls,
		decisions,
		tick,
		refresh,
		state,
		sends: () => calls.filter((c) => c[0] === "send-keys"),
	};
}

test("busy中も超過量と併存理由を記録し、主理由は従来のreturn順になる", async () => {
	const f = fixture({
		activity: true,
		status: "busy",
		pane: "esc to interrupt\n❯ ",
		codex: "codex-impl-1\t/fixture\t@1",
	});
	await f.tick(180000);
	const d = f.decisions.at(-1);
	assert.equal(d?.primaryReason, "activity-recent");
	assert.equal(d?.tokens, 150000);
	assert.equal(d?.overThreshold, true);
	assert.ok(d?.blockers.includes("screen-working"));
	assert.ok(d?.blockers.includes("session-busy"));
	assert.ok(d?.notObserved.includes("codex-age"));
	assert.equal(f.state().codexSince.size, 0, "診断が未登録Codexの観測起点を作らない");
	assert.deepEqual(f.sends(), []);
});

test("全到達前除外・画面・session・量不明の理由とnullを記録する", async () => {
	for (const [options, reason] of [
		[{ offline: true }, "channel-offline"],
		[{ windowMissing: true }, "window-missing"],
		[{ disabled: true }, "refresh-disabled"],
		[{ pane: "esc to interrupt\n❯ " }, "screen-working"],
		[{ pane: "Do you want to proceed?\n❯ " }, "permission-prompt"],
		[{ pane: "❯ input" }, "input-not-empty"],
		[{ sessionMissing: true }, "session-unknown"],
		[{ status: "busy" }, "session-busy"],
		[{ cwd: "/other" }, "cwd-mismatch"],
		[{ transcriptMissing: true }, "transcript-unknown"],
		[{ tokens: null }, "context-unknown"],
		[{ tokens: 99999 }, "below-threshold"],
	] as const) {
		const f = fixture(options);
		await f.tick(180000);
		assert.equal(f.decisions.at(-1)?.primaryReason, reason);
		assert.deepEqual(f.sends(), []);
		if (reason === "context-unknown" || reason === "session-unknown")
			assert.equal(f.decisions.at(-1)?.overThreshold, null);
	}
});

test("診断ON/OFFでCodexの120分起点・期限と通常idleの送信は同じ（独立N=3）", async () => {
	for (let trial = 0; trial < 3; trial++) {
		for (const codex of ["", "codex-impl-1\t/fixture\t@1"]) {
			const on = fixture({ codex });
			const off = fixture({ codex, diagnostics: false });
			for (const time of [0, 180000, 180000 + 120 * 60000 - 1, 180000 + 120 * 60000, 180000 + 120 * 60000 + 1]) {
				await on.tick(time);
				await off.tick(time);
				assert.deepEqual(on.sends(), off.sends());
				assert.deepEqual(on.state().codexSince, off.state().codexSince);
			}
			assert.equal(on.sends().filter((c) => c.includes("/clear")).length, codex ? 1 : 2);
		}
	}
});

test("診断は消えたCodexキーを削除せず、通常判定だけが削除する", async () => {
	const f = fixture({ activity: true });
	f.state().codexSince.set("@old:/fixture", 1);
	await f.tick(180000);
	assert.equal(f.state().codexSince.get("@old:/fixture"), 1);
});

test("排他・起動猶予・冷却・更新時刻・遷移中のearly returnにも固定主理由が付く", async () => {
	for (const [options, time, reason] of [
		[{ initialState: { refreshing: true } }, 180000, "refreshing"],
		[{ initialState: { wake: { sending: true } } }, 180000, "wake-sending"],
		[{ initialState: { limited: true } }, 180000, "limited"],
		[{}, 179999, "startup-grace"],
		[{ initialState: { lastRefreshAt: 180000 } }, 180000, "cooldown"],
		[{ captureFail: true }, 180000, "capture-unknown"],
		[{ logRecent: true }, 180000, "transcript-recent"],
		[{ subagentRecent: true }, 180000, "subagent-recent"],
		[{ codexFail: true }, 180000, "codex-busy"],
		[{ initialState: { transitionSession: "old" }, tokens: null }, 180000, "transition-unknown"],
	] as const) {
		const f = fixture(options);
		await f.refresh(time);
		assert.equal(f.decisions.at(-1)?.primaryReason, reason);
		assert.deepEqual(f.sends(), []);
	}
});

test("観測中にsessionが切り替わっても整理結果の量は実際の判定sessionへ結ぶ", async () => {
	const f = fixture({ observationSession: "another-session" });
	await f.tick(180000);
	assert.equal(f.decisions.at(-1)?.primaryReason, "refresh-success");
	assert.equal(f.decisions.at(-1)?.session, "old");
	assert.equal(f.decisions.at(-1)?.tokens, 150000);
});

test("診断のcallback失敗・timeoutが既存の整理判定を妨げず、30秒周期で重ねない", async () => {
	const failed = fixture({ failObservation: true });
	await failed.tick(180000);
	assert.equal(failed.sends().filter((c) => c.includes("/clear")).length, 1);
	let reads = 0;
	const pending = fixture({
		activity: true,
		readTranscript: () => {
			reads++;
			return new Promise(() => {});
		},
	});
	await pending.tick(180000);
	assert.equal(pending.decisions.at(-1)?.source, "unknown");
	await pending.tick(180001);
	assert.equal(reads, 1);
	await pending.tick(210000);
	assert.equal(reads, 1, "timeout後も未完了の読取に新しい読取を重ねない");
});

test("29.9秒間隔の連続tickでも整理が走ったtickのrefresh-successが残る", async () => {
	const f = fixture();
	await f.tick(150100);
	assert.equal(f.sends().filter((c) => c.includes("/clear")).length, 0);
	await f.tick(180000);
	assert.equal(f.sends().filter((c) => c.includes("/clear")).length, 1);
	assert.equal(f.decisions.at(-1)?.primaryReason, "refresh-success");
});

test("独立診断のI/O例外・timeoutでもengine単独の通常idle整理は進む（独立N=3）", async () => {
	for (let trial = 0; trial < 3; trial++) {
		for (const observationFailure of ["throw", "timeout"] as const) {
			const f = fixture({ observationFailure });
			await f.tick(180000);
			assert.equal(f.sends().filter((c) => c.includes("/clear")).length, 1);
			assert.equal(f.sends().filter((c) => c.includes("/loop")).length, 1);
			assert.equal(f.decisions.at(-1)?.result, true);
		}
	}
});

test("通常と独立観測は同じ厳密入力分類を使い、候補や実入力ではclearしない", async () => {
	for (const [pane, state] of [
		["❯ typed", "typed"],
		["❯ \x1b[2;90mghost\x1b[0m", "unknown"],
	] as const) {
		const f = fixture({ pane });
		await f.tick(180000);
		assert.equal(f.decisions.at(-1)?.primaryReason, "input-not-empty");
		assert.equal(f.decisions.at(-1)?.promptState, state);
		assert.deepEqual(f.sends(), []);
	}
	const f = fixture();
	await f.tick(180000);
	assert.equal(f.decisions.at(-1)?.promptState, "empty");
	assert.equal(f.decisions.at(-1)?.promptReason, "strict-empty");
});

const placeholderBodies = [
	"/discord-loop-engine:issue-loop",
	"漢字とひらがな、カタカナ。",
	"GitHub 上で確認して",
	"1a 2a 3a",
	'Try "how does Example.ts work?"',
];
const fixtureCanary = "PRIVATE_98";

function idlePlaceholder(
	body: string,
	options: {
		final?: "draft" | "styled-change" | "pid" | "pane" | "session" | "capture-failed" | "oversize" | "timeout";
		diagnosticOnly?: boolean;
		replaceAfterClear?: boolean;
		tokens?: number;
		name?: string;
		disabled?: boolean;
		unverified?: boolean;
		clearUnconfirmed?: boolean;
		clearSendFailed?: boolean;
		sessionLostAfterClear?: boolean;
		activityRace?: boolean;
		wakeRace?: boolean;
		phaseRace?: boolean;
		onDecision?: (d: RefreshDecision) => void;
	} = {},
) {
	const divider = "─".repeat(80);
	const screen = (input: string) =>
		[`history ${fixtureCanary}`, ...Array<string>(19).fill(""), divider, input, divider, "status", ""].join("\n");
	const plain = screen(`❯\u00a0${body}`);
	const styled = screen(`\x1b[39m❯\u00a0\x1b[2m${body}\x1b[0m`);
	let captures = 0;
	let replaced = false;
	let sessionChanged = false;
	const diagnosticCalls: string[][] = [];
	const meta = (pid: string, pane: string) => `3.4\t10\t$1\t@2\t${pane}\t${pid}\t80\t24\t2\t21\t1\t0\t1\t0\t0\t0\n`;
	const actual = (args: string[], cleared: boolean): ReturnType<Tmux> | undefined => {
		const final = captures >= 2;
		if (args[0] === "capture-pane") {
			if (cleared) return Promise.resolve({ ok: true, stdout: "❯ " });
			if (!args.includes("-N")) captures++;
			if (args.includes("-e")) {
				if (final && options.final === "capture-failed") return Promise.resolve({ ok: false, stdout: fixtureCanary });
				if (final && options.final === "oversize") return Promise.resolve({ ok: true, stdout: " ".repeat(65537) });
				if (final && options.final === "timeout") return new Promise(() => {});
				if (final && options.final === "styled-change")
					return Promise.resolve({ ok: true, stdout: `\x1b[39m${styled}` });
				if (final && options.final === "session") sessionChanged = true;
				if (final && options.wakeRace) Object.assign(f.state(), { wake: { sending: true } });
				if (final && options.phaseRace) (f.sup as unknown as { phaseArmed: Set<string> }).phaseArmed.add(f.target.name);
				return Promise.resolve({
					ok: true,
					stdout: options.diagnosticOnly || (final && options.final === "draft") ? plain : styled,
				});
			}
			return Promise.resolve({ ok: true, stdout: plain });
		}
		if (args[0] === "display-message" && args.at(-1)?.includes("cursor_flag")) {
			const pid = final && options.final === "pid" ? "124" : "123";
			const pane = replaced || (final && options.final === "pane") ? "%4" : "%3";
			return Promise.resolve({ ok: true, stdout: meta(pid, pane) });
		}
		if (args.includes("/clear") && options.clearSendFailed) return Promise.resolve({ ok: false, stdout: "" });
		return undefined;
	};
	const f = fixture({
		...options,
		tmuxOverride: actual,
		diagnosticTmux: async (args) => {
			diagnosticCalls.push(args);
			if (args[0] === "capture-pane") return { ok: true, stdout: args.includes("-e") ? styled : plain };
			if (args[0] === "display-message")
				return { ok: true, stdout: args.at(-1)?.includes("cursor_flag") ? meta("123", "%3") : "123" };
			return { ok: true, stdout: "" };
		},
		verifyPlaceholderRenderer: async (_server, pid) => (options.unverified ? null : { id: "fixture", process: pid }),
		wait: async () => {
			if (options.replaceAfterClear) replaced = true;
		},
		sessionId: () => (options.clearUnconfirmed ? "old" : sessionChanged ? "other" : undefined),
		activityAt: () => (options.activityRace && captures >= 2 ? 180000 : undefined),
	});
	return { ...f, diagnosticCalls };
}

test("候補の全種類は閾値以上なら同じ pane にだけ送り、未達なら両判定で送らない", async () => {
	for (const body of placeholderBodies) {
		const f = idlePlaceholder(body);
		await f.refresh(180000);
		assert.deepEqual(f.sends(), [
			["send-keys", "-t", "%3", "-l", "/clear"],
			["send-keys", "-t", "%3", "Enter"],
			["send-keys", "-t", "%3", "-l", "/loop"],
			["send-keys", "-t", "%3", "Enter"],
		]);
		assert.equal(f.decisions.at(-1)?.primaryReason, "refresh-success");
		assert.equal(f.decisions.at(-1)?.result, true);
		assert.equal(f.decisions.at(-1)?.promptState, "ghost-only");
		assert.equal(f.decisions.at(-1)?.promptReason, "verified-placeholder");
		assert.ok(f.calls.filter((a) => a.includes("-e")).length === 2);
		assert.equal(f.diagnosticCalls.filter((a) => a.includes("-e")).length, 1);

		const below = idlePlaceholder(body, { tokens: 99999 });
		await below.refresh(180000);
		assert.deepEqual(below.sends(), []);
		assert.equal(below.decisions.at(-1)?.primaryReason, "below-threshold");
		assert.ok(!below.decisions.at(-1)?.blockers.includes("input-not-empty"));
		assert.equal(below.decisions.at(-1)?.promptState, "ghost-only");
	}
});

test("直前の画面、対象、session、activity、wake、phase の変化と取得失敗は入力を送らない", async () => {
	for (const [options, reason] of [
		[{ final: "draft" }, "input-not-empty"],
		[{ final: "styled-change" }, "input-not-empty"],
		[{ final: "pid" }, "input-not-empty"],
		[{ final: "pane" }, "input-not-empty"],
		[{ final: "capture-failed" }, "input-not-empty"],
		[{ final: "oversize" }, "input-not-empty"],
		[{ final: "timeout" }, "input-not-empty"],
		[{ final: "session" }, "session-unknown"],
		[{ activityRace: true }, "activity-race"],
		[{ wakeRace: true }, "wake-race"],
		[{ phaseRace: true }, "refreshing"],
		[{ diagnosticOnly: true }, "input-not-empty"],
		[{ unverified: true }, "input-not-empty"],
	] as const) {
		const f = idlePlaceholder("1a 2a 3a", options);
		await f.refresh(180000);
		assert.deepEqual(f.sends(), [], JSON.stringify(options));
		assert.equal(f.decisions.at(-1)?.primaryReason, reason, JSON.stringify(options));
	}
});

test("窓口・無効設定・対象外には候補判定を適用しない", async () => {
	for (const [options, reason] of [
		[{ name: "concierge" }, "input-not-empty"],
		[{ disabled: true }, "refresh-disabled"],
	] as const) {
		const f = idlePlaceholder("ascii", options);
		await f.refresh(180000);
		assert.deepEqual(f.sends(), []);
		assert.equal(f.decisions.at(-1)?.primaryReason, reason);
		assert.ok([...f.calls, ...f.diagnosticCalls].every((a) => !a.includes("-N")));
	}
});

test("clear 後の対象交換では再開せず、空画面確認も同じ pane を読む", async () => {
	const f = idlePlaceholder("ascii", { replaceAfterClear: true });
	await f.refresh(180000);
	assert.equal(f.decisions.at(-1)?.result, false);
	assert.deepEqual(f.sends(), [
		["send-keys", "-t", "%3", "-l", "/clear"],
		["send-keys", "-t", "%3", "Enter"],
	]);
	const fallback = idlePlaceholder("ascii", { sessionLostAfterClear: true });
	await fallback.refresh(180000);
	assert.equal(fallback.decisions.at(-1)?.result, true);
	assert.ok(fallback.calls.some((a) => a.join(" ") === "capture-pane -p -t %3"));
	for (const options of [{ clearUnconfirmed: true }, { clearSendFailed: true }]) {
		const failed = idlePlaceholder("ascii", options);
		await failed.refresh(180000);
		assert.equal(failed.decisions.at(-1)?.primaryReason, "refresh-failed");
		assert.equal(failed.decisions.at(-1)?.result, false);
		assert.ok(failed.sends().every((a) => !a.includes("/loop")));
	}
});

test("idle 候補の成功を UTC 日別 JSONL に固定分類だけで保存する", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "refresh-98-"));
	const recorder = new RefreshDiagnostics(home);
	try {
		const f = idlePlaceholder(`候補 ${fixtureCanary}`, { onDecision: (d) => void recorder.record(d) });
		await f.refresh(180000);
		await recorder.close();
		const file = path.join(home, "refresh/decisions/1970-01-01.jsonl");
		const info = await lstat(file);
		const jsonl = await readFile(file, "utf8");
		assert.ok(info.isFile() && info.size > 0);
		assert.equal(info.size, Buffer.byteLength(jsonl));
		assert.equal(info.mode & 0o777, 0o600);
		assert.ok(jsonl.endsWith("\n"));
		assert.ok(!jsonl.includes(fixtureCanary) && !jsonl.includes("/fixture") && !jsonl.includes("%3"));
		const rows = jsonl
			.trimEnd()
			.split("\n")
			.map((row) => JSON.parse(row));
		assert.equal(rows.length, 1);
		const [row] = rows;
		assert.equal(row.schemaVersion, 1);
		assert.match(row.implementationHash, /^[0-9a-f]{64}$/);
		assert.equal(row.trigger ?? "idle", "idle");
		assert.equal(row.project, "worker");
		assert.equal(row.session, "old");
		assert.equal(row.promptState, "ghost-only");
		assert.equal(row.promptReason, "verified-placeholder");
		assert.equal(row.primaryReason, "refresh-success");
		assert.equal(row.result, true);
		assert.equal(row.count, 1);
		assert.equal(row.firstAt, 180000);
		assert.equal(row.lastAt, 180000);
		assert.equal(row.overThresholdCount, 1);
		assert.ok(!row.blockers.includes("input-not-empty"));
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("AC3 の合成集計は主因の count を使い、phase・境界・実行結果を分ける", () => {
	const base = {
		schemaVersion: 1,
		project: "worker",
		implementationHash: "a".repeat(64),
		firstAt: 100,
		lastAt: 199,
		count: 1,
		primaryReason: "below-threshold",
		blockers: ["input-not-empty"],
	};
	type Row = typeof base & { result?: boolean; trigger?: "phase"; promptReason?: string };
	const input = { ...base, primaryReason: "input-not-empty", count: 5 };
	const other = { ...base, count: 5 };
	const success = { ...base, result: true, primaryReason: "refresh-success" };
	const countFixture = (rows: Row[], missing = false) => {
		const excluded = new Set(["inactive", "native", "not-ready", "refresh-disabled", "startup-error"]);
		const idle = rows.filter((row) => !row.trigger && row.project === "worker" && !excluded.has(row.primaryReason));
		const counts = { input: 0, skips: 0, successes: 0, failures: 0, boundaryInput: 0, boundaryOther: 0 };
		if (
			missing ||
			idle.some(
				(row) =>
					row.implementationHash !== base.implementationHash ||
					row.schemaVersion !== 1 ||
					!Number.isSafeInteger(row.count) ||
					row.count < 1,
			)
		)
			return null;
		for (const row of idle) {
			if (row.lastAt < 100 || row.firstAt >= 200) continue;
			const blocked = row.primaryReason === "input-not-empty";
			if (row.firstAt < 100 || row.lastAt >= 200) {
				if (row.result === undefined) counts[blocked ? "boundaryInput" : "boundaryOther"] += row.count;
			} else if (row.result === undefined) {
				counts.skips += row.count;
				if (blocked) counts.input += row.count;
			} else if (row.result && row.primaryReason === "refresh-success") {
				counts.successes += row.count;
			} else if (!row.result) {
				counts.failures += row.count;
			}
		}
		const { skips, boundaryInput, boundaryOther, successes } = counts;
		const worst = 2 * (counts.input + boundaryInput) <= skips + boundaryInput;
		const best = 2 * counts.input <= skips + boundaryOther;
		return { ...counts, acceptance: skips === 0 || worst !== best ? null : worst && successes > 0 };
	};
	const common: Row[] = [
		{ ...success, trigger: "phase", count: 9 },
		{ ...success, lastAt: 200, count: 9 },
		{ ...base, result: false, primaryReason: "refresh-failed", count: 2 },
		{ ...input, project: "unrelated", count: 100 },
		{ ...base, primaryReason: "native", count: 100 },
	];
	assert.deepEqual(countFixture([...common, input, other, success]), {
		input: 5,
		skips: 10,
		successes: 1,
		failures: 2,
		boundaryInput: 0,
		boundaryOther: 0,
		acceptance: true,
	});
	assert.equal(countFixture([...common, input, other])?.acceptance, false);
	assert.equal(countFixture([...common, success])?.acceptance, null);
	assert.equal(countFixture([input, other, success, { ...input, firstAt: 99 }])?.acceptance, null);
	assert.equal(countFixture([input, other, success, { ...other, lastAt: 200 }])?.acceptance, true);
	assert.equal(countFixture([input, other, success, { ...other, firstAt: 199, lastAt: 245 }])?.boundaryOther, 5);
	assert.equal(countFixture([input, { ...other, implementationHash: "b".repeat(64) }]), null);
	assert.equal(countFixture([input, { ...other, count: 1.5 }]), null);
	assert.equal(countFixture([input, other, success], true), null);
	assert.throws(() => JSON.parse('{"count":'), SyntaxError);

	const unsupported = { ...input, promptReason: "unverified-renderer", count: 3 };
	const shapes = placeholderBodies.map(() => ({ ...other, count: 1 }));
	const partlyVerified = [...shapes.slice(0, 1), { ...input, count: shapes.length - 1 }, unsupported, success];
	assert.equal(countFixture(partlyVerified)?.acceptance, false);
	assert.equal(countFixture([...shapes, unsupported, success])?.acceptance, true);
});
