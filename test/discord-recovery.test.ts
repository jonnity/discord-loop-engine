// 停止中の Discord 投稿の回収（#106）で保証すること:
// - 導入初回は履歴を読まず、位置だけを Discord の Date の秒の先頭に置く
// - READY のたびに、保存位置と直近24時間の新しい方より後の許可ユーザーの文章だけを、一度だけ窓口へ渡す
// - 回収と Gateway の受信が重なっても、どの到着順でも配送は1回（回収で配送した投稿は Gateway 遅着でも止める）
// - 回収で配送する件数は直近24時間で最大50件。超えた分は「回収しなかった」と知らせる。境界 ID より新しい投稿は枠に数えない
// - 一時的な失敗は位置を動かさず再試行し、決まって起きる失敗・Date の異常は再試行しない
// - 停止中に付いた 🙆‍♂️ は、許可ユーザー・未回答の merge の照合を通して承認に使う（A-1050）
// - 保存は rename の1回で確定し、読み戻して同じ値になる。破損した保存物では回収を行わず通常受信を続ける
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { InboxStore, maxIdAtMs, snowMs } from "../src/discord-inbox.ts";
import { MAX_RECOVERED, Recovery, type RecoveryHooks } from "../src/discord-recovery.ts";
import type { RecoveryResponse } from "../src/rest.ts";
import { DEFAULT_REACTION_EMOJI, type DiscordMessage, route } from "../src/route.ts";

const EPOCH = 1420070400000n;
const idAt = (ms: number, n = 0) => String(((BigInt(ms) - EPOCH) << 22n) | BigInt(n));
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const HOUR = 3_600_000;
const ME = "111";
const BOT = "999";
const CH = "900";

const imf = (ms: number) => new Date(ms).toUTCString();
const msg = (ms: number, n = 0, o: Partial<DiscordMessage> & { text?: string } = {}): DiscordMessage => ({
	id: idAt(ms, n),
	channel_id: CH,
	content: o.text ?? `投稿 ${ms}`,
	author: { id: ME, username: "jon" },
	...o,
});

function ok(body: unknown, extra: Partial<RecoveryResponse> = {}): RecoveryResponse {
	return { status: 200, date: null, age: null, retryAfter: null, global: false, body, ...extra };
}

function fakeDiscord() {
	const f = {
		dateMs: T0 as number | null,
		botId: BOT,
		history: new Map<string, DiscordMessage[]>(),
		requests: [] as string[],
		fail: null as null | ((route: string) => RecoveryResponse | null),
		reactions: new Map<string, { name: string; users: { id: string; bot?: boolean }[] }[]>(),
		async recoveryGet(route: string): Promise<RecoveryResponse> {
			f.requests.push(route);
			const forced = f.fail?.(route);
			if (forced) return forced;
			if (route === "/users/@me") return ok({ id: f.botId }, { date: f.dateMs === null ? null : imf(f.dateMs) });
			let m = /^\/channels\/(\d+)$/.exec(route);
			if (m) return ok({ id: m[1], guild_id: "800", type: 0 });
			m = /^\/channels\/(\d+)\/messages\?limit=100(?:&before=(\d+))?$/.exec(route);
			if (m) {
				const all = [...(f.history.get(m[1] as string) ?? [])].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
				const before = m[2] ? BigInt(m[2]) : null;
				return ok(all.filter((x) => before === null || BigInt(x.id) < before).slice(0, 100));
			}
			m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(route);
			if (m)
				return ok({
					id: m[2],
					reactions: (f.reactions.get(m[2] as string) ?? []).map((r) => ({ emoji: { id: null, name: r.name } })),
				});
			m = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^?]+)\?limit=100&type=(\d)/.exec(route);
			if (m) {
				const r = (f.reactions.get(m[2] as string) ?? []).find((x) => encodeURIComponent(x.name) === m?.[3]);
				return ok(m[4] === "0" ? (r?.users ?? []) : []);
			}
			return { ...ok(null), status: 404 };
		},
	};
	return f;
}

async function harness(opts: { prior?: object; reactions?: RecoveryHooks["reactions"]; corrupt?: boolean } = {}) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle-rec-"));
	const file = path.join(dir, "discord-inbox.json");
	if (opts.corrupt) writeFileSync(file, "{ not json");
	else if (opts.prior) writeFileSync(file, JSON.stringify(opts.prior));
	const store = await InboxStore.open(file);
	const api = fakeDiscord();
	const delivered: { id: string; content: string; postedMs: number; meta: Record<string, string> }[] = [];
	const notices: { kind: string; text: string }[] = [];
	const timers: { fn: () => void; ms: number; live: boolean }[] = [];
	const clock = { t: 0 };
	const hooks: RecoveryHooks = {
		channelIds: () => [CH],
		allowedUserIds: () => [ME],
		classify: (m) =>
			route(m, { botUserId: BOT, allowedUserIds: [ME], channelIds: [CH], pendingPermissions: new Map() }),
		deliver: (m, r, postedMs) => delivered.push({ id: m.id, content: r.content, postedMs, meta: r.meta }),
		notice: (kind, text) => notices.push({ kind, text }),
		...(opts.reactions ? { reactions: opts.reactions } : {}),
	};
	const rec = new Recovery({
		api,
		store,
		hooks,
		mono: () => clock.t,
		sleep: async (ms) => {
			clock.t += ms;
		},
		setTimer: (fn, ms) => {
			const t = { fn, ms, live: true };
			timers.push(t);
			return t;
		},
		clearTimer: (t) => {
			(t as { live: boolean }).live = false;
		},
	});
	return {
		dir,
		file,
		store,
		api,
		rec,
		delivered,
		notices,
		timers,
		clock,
		async ready(id = BOT) {
			rec.onReady(id);
			await rec.idle;
		},
		disk: () => JSON.parse(readFileSync(file, "utf8")),
		close: () => rmSync(dir, { recursive: true, force: true }),
	};
}

const prior = (fromMs: number, extra: object = {}) => ({
	version: 1,
	lastDiscordDateMs: null,
	streams: { [CH]: { kind: "guild", resumeAt: { kind: "time", fromMs } } },
	seen: {},
	recovered: [],
	removedRecoveryMs: [],
	...extra,
});

test("導入初回は履歴を読まず、位置を Date の秒の先頭に置く。次の READY から回収する", async () => {
	const h = await harness();
	try {
		await h.ready();
		assert.deepEqual(h.api.requests, ["/users/@me"]);
		assert.deepEqual(h.disk().streams[CH].resumeAt, { kind: "time", fromMs: T0 });
		assert.equal(h.delivered.length, 0);
		h.api.history.set(CH, [msg(T0 + 5000)]);
		h.api.dateMs = T0 + 60_000;
		await h.ready();
		assert.equal(h.delivered.length, 1);
	} finally {
		h.close();
	}
});

test("保存位置より後の許可ユーザーの文章だけを、停止中の投稿として一度だけ回収する", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const p1 = msg(T0 - 30 * 60_000);
		const p2 = msg(T0 - 10 * 60_000);
		h.api.history.set(CH, [
			msg(T0 - 3 * HOUR, 0, { text: "前回より前" }),
			p1,
			msg(T0 - 20 * 60_000, 0, { author: { id: BOT, bot: true } }),
			msg(T0 - 19 * 60_000, 0, { author: { id: "222" } }),
			msg(T0 - 18 * 60_000, 0, { content: "  " }),
			p2,
		]);
		await h.ready();
		assert.deepEqual(
			h.delivered.map((d) => d.id),
			[p1.id, p2.id],
		);
		assert.equal(h.delivered[0]?.postedMs, snowMs(p1.id));
		// 通常の受信と同じ route を通るので、本人確認の属性も同じ（現投稿の user_id と chat_id の一致）
		assert.equal(h.delivered[0]?.meta.verified, "owner");
		assert.equal(h.delivered[0]?.meta.user_id, ME);
		assert.equal(h.notices.length, 0);
		// 位置は進み、回収した ID は24時間覚える。保存は読み戻して同じ値になる
		assert.ok((h.store.floorOf(CH) as number) >= snowMs(p2.id));
		assert.deepEqual(
			h.disk().recovered.map((r: { id: string }) => r.id),
			[p1.id, p2.id],
		);
		assert.deepEqual((await InboxStore.open(h.file)).state, h.store.state);
		// 再 Identify（同じ履歴）でも再配送しない
		h.api.dateMs = T0 + 60_000;
		await h.ready();
		assert.equal(h.delivered.length, 2);
	} finally {
		h.close();
	}
});

test("Gateway が先でも後でも、同じ投稿は1回だけ（回収で配送した投稿の遅着は止め、受信済みは候補から外す）", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const early = msg(T0 - 10 * 60_000, 1);
		const viaRest = msg(T0 - 5 * 60_000, 2);
		h.api.history.set(CH, [early, viaRest]);
		// Gateway 先行: 受信済みなので回収の候補にならない
		assert.equal(h.store.receive(early), "deliver");
		await h.ready();
		assert.deepEqual(
			h.delivered.map((d) => d.id),
			[viaRest.id],
		);
		// REST 先行・Gateway 遅着: 位置が進んで seen が削られても、recovered で止まる
		assert.equal(h.store.receive(viaRest), "dup");
		// 同じ Gateway の重複（確定前なら seen で止まる）
		const live = msg(T0 + 100, 4);
		assert.equal(h.store.receive(live), "deliver");
		assert.equal(h.store.receive(live), "dup");
	} finally {
		h.close();
	}
});

test("回収は直近24時間で最大50件。超えた分は回収せず1回知らせ、境界 ID より新しい投稿は数えず Gateway に任せる", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const all = Array.from({ length: 60 }, (_, i) => msg(T0 - 100 * 60_000 + i * 60_000));
		const cutMs = T0 + 999 + 2000;
		const atCut = msg(cutMs, 7);
		const live = msg(cutMs + 1, 8);
		h.api.history.set(CH, [...all, atCut, live]);
		await h.ready();
		const ids = h.delivered.map((d) => d.id);
		assert.equal(ids.length, MAX_RECOVERED);
		// 新しい方から50件（境界ちょうどの1件を含む）を古い順に配送する
		assert.equal(ids.at(-1), atCut.id);
		assert.ok(!ids.includes(live.id));
		const skipped = h.notices.filter((n) => n.kind === "skipped");
		assert.equal(skipped.length, 1);
		assert.match(skipped[0]?.text ?? "", /11 件/);
		// 位置は min(先頭の ID, 境界 ID) なので、境界より新しい投稿は次の走査の対象に残る
		assert.equal(h.store.floorOf(CH), cutMs);
		// Gateway は枠を見ずに通常配送する（回収では届けていないので1回目）
		assert.equal(h.store.receive(live), "deliver");
		// 次の READY では枠が埋まっていて、同じ投稿を回収も再通知もしない
		h.api.dateMs = T0 + 120_000;
		await h.ready();
		assert.equal(h.delivered.length, MAX_RECOVERED);
		assert.equal(h.notices.filter((n) => n.kind === "skipped").length, 1);
		// 24時間たつと枠は空く
		h.api.dateMs = T0 + 25 * HOUR;
		h.api.history.set(CH, [msg(T0 + 24 * HOUR + 10_000)]);
		await h.ready();
		assert.equal(h.delivered.length, MAX_RECOVERED + 1);
	} finally {
		h.close();
	}
});

test("枠外にした投稿が後から Gateway で届いたら、まだ配送していないので通常配送する", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const old = Array.from({ length: MAX_RECOVERED }, (_, i) => msg(T0 - 90 * 60_000 + i * 1000));
		h.api.history.set(CH, old);
		await h.ready();
		assert.equal(h.delivered.length, MAX_RECOVERED);
		const w = msg(T0 + 500, 3);
		h.api.history.set(CH, [...old, w]);
		h.api.dateMs = T0 + 60_000;
		await h.ready();
		assert.equal(h.notices.filter((n) => n.kind === "skipped").length, 1);
		assert.equal(h.store.receive(w), "deliver");
		assert.equal(h.store.receive(w), "dup");
	} finally {
		h.close();
	}
});

test("一時的な失敗は位置を動かさず1回だけ知らせ、1分後の再試行で回収する", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const p = msg(T0 - 10 * 60_000);
		h.api.history.set(CH, [p]);
		h.api.fail = (r) => (r.includes("/messages?") ? { ...ok(null), status: 503 } : null);
		await h.ready();
		assert.equal(h.delivered.length, 0);
		assert.equal(h.store.floorOf(CH), T0 - 2 * HOUR);
		assert.equal(h.notices.filter((n) => n.kind === "unverified").length, 1);
		assert.deepEqual(
			h.timers.map((t) => t.ms),
			[60_000],
		);
		// 続けて失敗しても同じ範囲の通知は繰り返さず、間隔は 5 分に延びる
		h.timers[0]?.fn();
		await h.rec.idle;
		assert.equal(h.notices.filter((n) => n.kind === "unverified").length, 1);
		assert.equal(h.timers[1]?.ms, 300_000);
		h.api.fail = null;
		h.timers[1]?.fn();
		await h.rec.idle;
		assert.deepEqual(
			h.delivered.map((d) => d.id),
			[p.id],
		);
		assert.equal(h.timers.length, 2);
		// 新しい READY は予約を取り消す
	} finally {
		h.close();
	}
});

test("READY は予約済みの再試行を取り消す", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		h.api.fail = (r) => (r.includes("/messages?") ? { ...ok(null), status: 503 } : null);
		await h.ready();
		assert.equal(h.timers[0]?.live, true);
		h.api.fail = null;
		await h.ready();
		assert.equal(h.timers[0]?.live, false);
	} finally {
		h.close();
	}
});

test("2ページ目の決まって起きる失敗でも、検証済みの1ページ目の候補は配送し、再試行しない", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		const p = msg(T0 - 10 * 60_000);
		const filler = Array.from({ length: 99 }, (_, i) =>
			msg(T0 - 9 * 60_000 - (i + 1) * 1000 + 500, 0, { author: { id: BOT, bot: true } }),
		);
		h.api.history.set(CH, [p, ...filler]);
		h.api.fail = (r) => (r.includes("&before=") ? { ...ok(null), status: 404 } : null);
		await h.ready();
		assert.deepEqual(
			h.delivered.map((d) => d.id),
			[p.id],
		);
		assert.equal(h.notices.filter((n) => n.kind === "unverified").length, 1);
		assert.equal(h.timers.length, 0);
		assert.ok((h.store.floorOf(CH) as number) >= snowMs(p.id));
	} finally {
		h.close();
	}
});

test("Date が検証できないときは位置を動かさず、再試行せず、履歴を読まない", async () => {
	for (const bad of [null, "yesterday"]) {
		const h = await harness({ prior: prior(T0 - 2 * HOUR) });
		try {
			h.api.history.set(CH, [msg(T0 - 10 * 60_000)]);
			h.api.fail = (r) => (r === "/users/@me" ? ok({ id: BOT }, { date: bad }) : null);
			await h.ready();
			assert.equal(h.delivered.length, 0);
			assert.equal(h.store.floorOf(CH), T0 - 2 * HOUR);
			assert.equal(h.timers.length, 0);
			assert.equal(h.notices.filter((n) => n.kind === "unverified").length, 1);
			assert.ok(!h.api.requests.some((r) => r.includes("/messages")));
		} finally {
			h.close();
		}
	}
});

test("Bot ID が最初と違う READY では回収しない。通常の受信は止めない", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		h.api.history.set(CH, [msg(T0 - 1000)]);
		await h.ready();
		const n = h.api.requests.length;
		await h.ready("12345");
		assert.equal(h.api.requests.length, n);
		assert.equal(h.notices.filter((x) => x.kind === "unverified").length, 1);
	} finally {
		h.close();
	}
});

test("保存物が壊れているときは元ファイルを保持し、回収せず1回知らせる。受信は重複排除だけで続く", async () => {
	const h = await harness({ corrupt: true });
	try {
		assert.equal(h.store.persistent, false);
		await h.ready();
		await h.ready();
		assert.equal(h.api.requests.length, 0);
		assert.equal(h.notices.length, 1);
		assert.equal(readFileSync(h.file, "utf8"), "{ not json");
		const m = msg(T0);
		assert.equal(h.store.receive(m), "deliver");
		assert.equal(h.store.receive(m), "dup");
	} finally {
		h.close();
	}
});

test("読込みの検証: 位置より古い seen・ID と ms の不一致・参照先の無い seen は破損として扱う", async () => {
	const id = idAt(T0, 1);
	const cases: object[] = [
		prior(T0, { seen: { [id]: { ms: snowMs(id) - 1, ch: CH } } }),
		prior(T0 + 1000, { seen: { [id]: { ms: snowMs(id), ch: CH } } }),
		prior(T0, { seen: { [id]: { ms: snowMs(id), ch: "777" } } }),
		prior(T0, { seen: { [id]: { ms: snowMs(id), ch: CH, skip: false } } }),
		prior(T0, { recovered: [{ id, ms: snowMs(id), ch: CH }], seen: { [id]: { ms: snowMs(id), ch: CH } } }),
		prior(T0, { removedRecoveryMs: [1.5] }),
	];
	for (const c of cases) {
		const h = await harness({ prior: c });
		try {
			assert.equal(h.store.persistent, false, JSON.stringify(c));
		} finally {
			h.close();
		}
	}
	// 正常な保存物は、skip の有無も含めて往復で変わらない
	const good = prior(T0 - HOUR, {
		seen: { [id]: { ms: snowMs(id), ch: CH, skip: true } },
		recovered: [{ id: idAt(T0 - 1000), ms: snowMs(idAt(T0 - 1000)), ch: CH }],
		removedRecoveryMs: [T0 - 5, T0 - 5],
		lastDiscordDateMs: T0,
	});
	const h = await harness({ prior: good });
	try {
		assert.equal(h.store.persistent, true);
		assert.deepEqual(h.store.state, good);
		await h.store.persist();
		assert.deepEqual(h.disk(), good);
	} finally {
		h.close();
	}
});

test("設定から外れたチャンネルのストリームは掃除され、回収済みの件数だけ枠に残る", async () => {
	const rid = idAt(T0 - 1000);
	const h = await harness({
		prior: {
			version: 1,
			lastDiscordDateMs: null,
			streams: {
				[CH]: { kind: "guild", resumeAt: { kind: "time", fromMs: T0 - HOUR } },
				"777": { kind: "guild", resumeAt: { kind: "time", fromMs: T0 - HOUR } },
			},
			seen: {},
			recovered: [{ id: rid, ms: snowMs(rid), ch: "777" }],
			removedRecoveryMs: [],
		},
	});
	try {
		await h.ready();
		assert.deepEqual(Object.keys(h.disk().streams), [CH]);
		assert.deepEqual(h.disk().recovered, []);
		assert.deepEqual(h.disk().removedRecoveryMs, [snowMs(rid)]);
		assert.ok(!h.api.requests.some((r) => r.startsWith("/channels/777")));
	} finally {
		h.close();
	}
});

test("境界 ID は Date の秒の終わり＋2秒の最大 Snowflake", () => {
	const id = maxIdAtMs(T0 + 2999);
	assert.equal(snowMs(id), T0 + 2999);
	assert.ok(BigInt(idAt(T0 + 2999, 5)) <= BigInt(id));
	assert.ok(BigInt(idAt(T0 + 3000)) > BigInt(id));
});

test("停止中に付いた 🙆‍♂️ は、許可ユーザーの分だけを未回答の merge の承認に使う（bot・許可外・別の絵文字は使わない）", async () => {
	const applied: string[] = [];
	const h = await harness({
		prior: prior(T0 - HOUR),
		reactions: {
			targets: () => [{ attention: "A-7", channelId: CH, messageIds: ["501", "502"] }],
			emoji: () => DEFAULT_REACTION_EMOJI,
			apply: async (id, userId, _name, messageId) => {
				applied.push(`${id}:${userId}:${messageId}`);
				return true;
			},
		},
	});
	try {
		h.api.reactions.set("502", [
			{ name: "👍", users: [{ id: ME }] },
			// FE0F の有無だけが違う並びは同じ絵文字として扱う（live と同じ isOkEmoji）
			{ name: DEFAULT_REACTION_EMOJI.replace("️", ""), users: [{ id: "222" }, { id: BOT, bot: true }, { id: ME }] },
		]);
		await h.ready();
		assert.deepEqual(applied, [`A-7:${ME}:502`]);
		// 全部確かめられたので、次の READY の再試行では繰り返さない（再度の READY では照合し直す）
		assert.equal(h.timers.length, 0);
	} finally {
		h.close();
	}
});

test("リアクションの照合が一時的に失敗したら再試行し、設定が無効なら何もしない", async () => {
	const applied: string[] = [];
	let emoji: string | null = DEFAULT_REACTION_EMOJI;
	const h = await harness({
		prior: prior(T0 - HOUR),
		reactions: {
			targets: () => [{ attention: "A-7", channelId: CH, messageIds: ["502"] }],
			emoji: () => emoji,
			apply: async (id) => {
				applied.push(id);
				return true;
			},
		},
	});
	try {
		h.api.reactions.set("502", [{ name: DEFAULT_REACTION_EMOJI, users: [{ id: ME }] }]);
		h.api.fail = (r) => (r === "/channels/900/messages/502" ? { ...ok(null), status: 503 } : null);
		await h.ready();
		assert.deepEqual(applied, []);
		assert.equal(h.timers.length, 1);
		h.api.fail = null;
		h.timers[0]?.fn();
		await h.rec.idle;
		assert.deepEqual(applied, ["A-7"]);
		emoji = null;
		const n = h.api.requests.length;
		await h.ready();
		assert.ok(!h.api.requests.slice(n).some((r) => r.includes("/messages/502")));
	} finally {
		h.close();
	}
});

test("stop は進行中の世代と再試行の予約を止める", async () => {
	const h = await harness({ prior: prior(T0 - 2 * HOUR) });
	try {
		h.api.fail = (r) => (r.includes("/messages?") ? { ...ok(null), status: 503 } : null);
		await h.ready();
		h.rec.stop();
		assert.equal(h.timers[0]?.live, false);
		mkdirSync(h.dir, { recursive: true });
	} finally {
		h.close();
	}
});
