// engine に回収を繋いだときの保証（#106）:
// - READY で回収した投稿は【停止中の投稿｜投稿時刻】と meta で窓口へ届き、通常の受信と同じ本人確認の属性を持つ。👀 や不在の返信は出さない
// - 回収済みの投稿が Gateway に遅れて届いても窓口へは渡さない。新しい投稿は通常どおり1回届き 👀 が付く
// - 停止中に付いた 🙆‍♂️ は、未回答の merge の承認として、ライブのリアクションと同じ記録・配送になる
// - 回収用 GET を持たない rest（従来の代役）では回収は無効で、従来の受信経路のまま
import "./isolate.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import type { Config } from "../src/config.ts";
import { LIMITS, Recovery } from "../src/discord-recovery.ts";
import { Engine } from "../src/engine.ts";
import type { RecoveryResponse } from "../src/rest.ts";
import { DEFAULT_REACTION_EMOJI, type DiscordMessage } from "../src/route.ts";

const EPOCH = 1420070400000n;
const idAt = (ms: number, n = 0) => String(((BigInt(ms) - EPOCH) << 22n) | BigInt(n));
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const ME = "111";
const CH = "900";

function build(ctx: TestContext, withRecovery: boolean) {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-"));
	const config = {
		home,
		socketPath: path.join(home, "engine.sock"),
		channelIds: [CH],
		defaultChannelId: CH,
		allowedUserIds: [ME],
		permissionRelay: false,
		tmuxSession: "dle-test",
		workspaceDir: path.join(home, "ws"),
		claudeBin: "claude",
		concierge: {
			model: "sonnet",
			extraArgs: [],
			allowedTools: [],
			refresh: { enabled: false, maxTokens: 1, maxEvents: 1, contextPercent: 15 },
		},
		worker: {
			model: null,
			extraArgs: [],
			initialPrompt: "x",
			refresh: {
				enabled: false,
				maxTokens: 1,
				contextPercent: 15,
				idleSeconds: 1,
				cooldownMinutes: 1,
				codexIgnoreAfterMinutes: 1,
			},
		},
		retro: { everyDoneTasks: 5, everyDays: 7, promoteAfter: 3 },
		board: { enabled: false },
	} as unknown as Config;
	const history: DiscordMessage[] = [];
	let historyReads = 0;
	const reactionUsers: Record<string, { id: string; username: string }[]> = {};
	const calls: string[] = [];
	const rest = {
		calls,
		channel: async (id: string) => ({ id, guild_id: "800", type: 0 }),
		sendMessage: async (channelId: string, m: { content: string }) => {
			calls.push(`send:${m.content.slice(0, 20)}`);
			return { id: String(calls.length + 5000), channel_id: channelId };
		},
		editMessage: async () => ({}),
		pin: async () => ({}),
		react: async (_c: string, id: string, emoji: string) => {
			calls.push(`react:${id}:${emoji}`);
			return {};
		},
		recoveryGet: async (route: string): Promise<RecoveryResponse> => {
			const base = { date: null, age: null, retryAfter: null, global: false } as const;
			if (route === "/users/@me")
				return { ...base, status: 200, date: new Date(T0).toUTCString(), body: { id: "999" } };
			if (/^\/channels\/\d+$/.test(route)) return { ...base, status: 200, body: { id: CH, guild_id: "800" } };
			if (route.includes("/messages?limit=100")) {
				historyReads++;
				return { ...base, status: 200, body: [...history].reverse() };
			}
			const r = /^\/channels\/\d+\/messages\/(\d+)\/reactions\//.exec(route);
			if (r) return { ...base, status: 200, body: reactionUsers[r[1] as string] ?? [] };
			const m = /^\/channels\/\d+\/messages\/(\d+)$/.exec(route);
			if (m)
				return {
					...base,
					status: 200,
					body: {
						id: m[1],
						reactions: reactionUsers[m[1] as string] ? [{ emoji: { id: null, name: DEFAULT_REACTION_EMOJI } }] : [],
					},
				};
			return { ...base, status: 404, body: null };
		},
	};
	const stub = withRecovery ? rest : (({ recoveryGet: _g, ...r }) => r)(rest);
	let onMessage: (d: unknown) => void = () => {};
	let onReady: (u: { id: string } | null) => void = () => {};
	let now = 0;
	const engine = new Engine({
		recovery: { mono: () => now },
		config,
		rest: stub as never,
		log: () => {},
		gatewayFactory: (h) => {
			onMessage = h.onMessage;
			onReady = h.onReady;
			return { start() {}, stop() {}, connected: true, user: { id: "999" } };
		},
	});
	const receive = ctx.mock.method(engine, "onDiscordMessage");
	const ready = ctx.mock.method(Recovery.prototype, "onReady");
	return {
		engine,
		home,
		history,
		reactionUsers,
		calls,
		discord: (d: DiscordMessage) => {
			// Gateway のコールバックは void なので、そこから呼ばれた受信処理の完了を待つ。
			const index = receive.mock.callCount();
			onMessage(d);
			const result = receive.mock.calls[index]?.result;
			assert.ok(result);
			return result;
		},
		ready: async () => {
			// 初回は受信記録の読込み後に走査が始まる。再接続時は世代間隔を進め、新しい走査まで待つ。
			now += LIMITS.genGapMs;
			const index = ready.mock.callCount();
			onReady({ id: "999" });
			if (!withRecovery) {
				assert.equal(ready.mock.callCount(), 0);
				return;
			}
			await ctx.waitFor(() => assert.equal(ready.mock.callCount(), index + 1), { timeout: 5000 });
			const recovery = ready.mock.calls[index]?.this;
			assert.ok(recovery instanceof Recovery);
			await recovery.idle;
			assert.equal(historyReads, index + 1);
		},
	};
}

const post = (ms: number, n = 0): DiscordMessage => ({
	id: idAt(ms, n),
	channel_id: CH,
	guild_id: "800",
	content: `投稿 ${ms}`,
	author: { id: ME, username: "jon" },
});
const seedState = (home: string, fromMs: number) =>
	writeFileSync(
		path.join(home, "discord-inbox.json"),
		JSON.stringify({
			version: 1,
			lastDiscordDateMs: null,
			streams: { [CH]: { kind: "guild", resumeAt: { kind: "time", fromMs } } },
			seen: {},
			recovered: [],
			removedRecoveryMs: [],
		}),
	);

test("READY で回収した投稿は停止中の投稿として窓口へ届き、Gateway の遅着は渡さず、新しい投稿は通常どおり届く", async (ctx) => {
	const t = build(ctx, true);
	try {
		seedState(t.home, T0 - 3_600_000);
		const p = post(T0 - 600_000, 1);
		t.history.push(p);
		await t.engine.start();
		await t.ready();
		const got = t.engine.ledger.drain("concierge");
		assert.equal(got.length, 1);
		const at = new Date(T0 - 600_000).toISOString();
		assert.equal(got[0]?.content.split("\n")[0], `【停止中の投稿｜${at}】`);
		assert.deepEqual(
			{ ...got[0]?.meta },
			{
				chat_id: CH,
				message_id: p.id,
				user: "jon",
				user_id: ME,
				source: "channel",
				verified: "owner",
				discord_delivery: "recovery",
				discord_posted_at: at,
			},
		);
		// 回収では 👀 も受付の返信も出さない
		assert.deepEqual(t.calls, []);
		// Gateway に遅れて同じ投稿が届いても渡さない
		await t.discord(p);
		assert.equal(t.engine.ledger.drain("concierge").length, 0);
		// 新しい投稿は通常の受信（回収の属性なし）で、受付の 👀（窓口不在の返信）が付く
		const live = post(T0 + 60_000, 2);
		await t.discord(live);
		const next = t.engine.ledger.drain("concierge");
		assert.equal(next.length, 1);
		assert.equal(next[0]?.meta.discord_delivery, undefined);
		assert.ok(t.calls.length === 1);
	} finally {
		await t.engine.stop();
		rmSync(t.home, { recursive: true, force: true });
	}
});

test("停止中に付いた 🙆‍♂️ は未回答の merge の承認になり、2回目の READY では二重に答えない", async (ctx) => {
	const t = build(ctx, true);
	try {
		seedState(t.home, T0 - 3_600_000);
		t.history.push(post(T0 - 1000, 1));
		await t.engine.start();
		t.engine.ledger.upsertProject({
			name: "proj",
			repo: "example/project",
			path: t.home,
			active: true,
			mode: "harness",
		});
		const task = t.engine.ledger.createTask({ project: "proj", title: "対象", issue: "7" });
		const { attention } = t.engine.ledger.addAttention({
			taskId: task.id,
			project: "proj",
			issue: "7",
			pr: "8",
			kind: "merge",
			title: "マージ承認",
			url: "",
			summary: "s",
		});
		t.engine.ledger.setAttentionMessage(attention.id, "5001", ["5001"]);
		t.reactionUsers["5001"] = [{ id: ME, username: "jon" }];
		await t.ready();
		const a = t.engine.ledger.attention().find((x) => x.id === attention.id);
		assert.equal(a?.status, "resolved");
		assert.equal(a?.answer, "OK（Discord リアクション: jon）");
		const toWorker = t.engine.ledger.drain("proj");
		assert.equal(toWorker.length, 1);
		assert.equal(toWorker[0]?.meta.attention, attention.id);
		await t.ready();
		assert.equal(t.engine.ledger.drain("proj").length, 0);
	} finally {
		await t.engine.stop();
		rmSync(t.home, { recursive: true, force: true });
	}
});

test("回収用 GET を持たない rest では回収を行わず、受信記録も作らない（従来の経路）", async (ctx) => {
	const t = build(ctx, false);
	try {
		t.history.push(post(T0 - 1000, 1));
		await t.engine.start();
		await t.ready();
		await t.discord(post(T0 + 1000, 2));
		assert.equal(t.engine.ledger.drain("concierge").length, 1);
		assert.equal(existsSync(path.join(t.home, "discord-inbox.json")), false);
	} finally {
		await t.engine.stop();
		rmSync(t.home, { recursive: true, force: true });
	}
});
