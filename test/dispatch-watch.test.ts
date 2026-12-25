// 窓口の依頼（dispatch）の記録と完了通知を、実 Engine（fake の Discord REST と注入した時計）で保証すること:
// - dispatch が D-番号で記録され、不正な task_id では何も残らない
// - worker の info（--dispatch）が 1 回だけ投稿され、依頼を閉じる。保険・マージ完了・窓口の完了との重複が無い
// - 30 分閉じない依頼は窓口へ一覧が 1 回送られ、一覧が変わったときだけ再送される
// - 壊れた dispatches.json は上書きされず、本来の仕事を止めない
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Config } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";

const { Engine } = (await import(
	pathToFileURL(path.resolve("src", "engine.ts")).href
)) as typeof import("../src/engine.ts");

const CH = "900";
const MIN = 60_000;
const T0 = Date.parse("2026-12-25T00:00:00Z");

function setup(overdueMinutes?: number, existingHome?: string) {
	const home = existingHome ?? mkdtempSync(path.join(os.tmpdir(), "dle-"));
	const calls: { kind: string; content: string }[] = [];
	const hooks = { send: null as null | (() => Promise<void>) };
	let n = 0;
	const rest = {
		channel: async (id: string) => ({ id, guild_id: "800", type: 0 }),
		sendMessage: async (channelId: string, m: { content: string }) => {
			await hooks.send?.();
			calls.push({ kind: "send", content: m.content });
			return { id: String(++n), channel_id: channelId, attachments: [] };
		},
		editMessage: async () => ({}),
		pin: async () => ({}),
		react: async () => ({}),
	};
	const config: Config = {
		home,
		socketPath: path.join(home, "engine.sock"),
		channelIds: [CH],
		defaultChannelId: CH,
		allowedUserIds: ["111"],
		permissionRelay: false,
		tmuxSession: "dle-test",
		workspaceDir: path.join(home, "ws"),
		claudeBin: "claude",
		concierge: {
			model: "sonnet",
			extraArgs: [],
			allowedTools: [],
			refresh: { enabled: true, maxTokens: 100000, maxEvents: 40, contextPercent: 15 },
		},
		worker: {
			model: null,
			extraArgs: [],
			initialPrompt: "/discord-loop-engine:issue-loop",
			refresh: {
				enabled: true,
				maxTokens: 100000,
				contextPercent: 15,
				idleSeconds: 180,
				cooldownMinutes: 30,
				codexIgnoreAfterMinutes: 120,
			},
		},
		retro: { everyDoneTasks: 5, everyDays: 7, promoteAfter: 3 },
		board: { enabled: false },
		...(overdueMinutes ? { dispatch: { overdueMinutes } } : {}),
	};
	const clock = { now: T0 };
	const logs: string[] = [];
	const engine = new Engine({
		config,
		// biome-ignore lint/suspicious/noExplicitAny: fake REST は必要なメソッドだけ持つ
		rest: rest as any,
		log: (m) => logs.push(m),
		boardDebounceMs: 10,
		wakeWall: () => clock.now,
		gatewayFactory: () => ({ start() {}, stop() {}, connected: true, user: { id: "999", username: "bot" } }),
	});
	engine.ledger.upsertProject({ name: "live", repo: "example/live", path: home, active: true, mode: "harness" });
	engine.ledger.upsertProject({ name: "other", repo: "example/other", path: home, active: true, mode: "harness" });
	const concierge = { role: "concierge" as const, name: "concierge" };
	const worker = (name = "live") => ({ role: "worker" as const, name });
	const cli = { role: "cli" as const, name: "cli" };
	const file = () => JSON.parse(readFileSync(path.join(home, "dispatches.json"), "utf8"));
	const item = (id: string) => file().items.find((d: { id: string }) => d.id === id);
	const notices = () => calls.filter((c) => c.content.includes("お知らせ"));
	const merges = () => calls.filter((c) => c.content.includes("🔵"));
	const outbox = (name = "concierge") => {
		try {
			return readFileSync(path.join(home, "outbox", `${name}.jsonl`), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as { content: string; meta: Record<string, string> });
		} catch {
			return [];
		}
	};
	const toConcierge = (kind: string) => outbox().filter((e) => e.meta.kind === kind);
	const dispatch = (task_id?: string, project = "live", text = "公開して") =>
		engine.call(concierge, "dispatch", { project, text, ...(task_id ? { task_id } : {}) }) as Promise<{
			delivery: string;
			dispatch: string | null;
			warning?: string;
		}>;
	const info = (id: string, project = "live", body = "公開しました") =>
		engine.call(cli, "notify", {
			project,
			event: "info",
			title: "公開",
			url: "https://example.com/r",
			body,
			dispatch: id,
		}) as Promise<{ dispatch: { id: string; result: string } }>;
	const task = (project = "live", extra: Record<string, string> = {}) => {
		const t = engine.ledger.createTask({ project, title: "公開作業", issue: "12" });
		if (Object.keys(extra).length) engine.ledger.updateTask(t.id, extra);
		return t;
	};
	const pendingTask = () =>
		engine.ledger.createTask({
			project: "live",
			title: "公開作業",
			issue: "12",
			postMerge: "pending",
			next: "公開する",
		});
	return {
		engine,
		home,
		calls,
		hooks,
		clock,
		logs,
		concierge,
		worker,
		cli,
		file,
		item,
		notices,
		merges,
		outbox,
		toConcierge,
		dispatch,
		info,
		task,
		pendingTask,
	};
}

test("T1: dispatch は D-番号で記録され、配送本文と meta に入り、task 無しは（D-n）になる", async () => {
	const s = setup();
	const t = s.task();
	const r = await s.dispatch(t.id);
	assert.deepEqual(r, { delivery: "queued", dispatch: "D-1" });
	assert.equal(s.item("D-1").status, "open");
	assert.equal(s.item("D-1").taskId, t.id);
	const e = s.outbox("live")[0];
	assert.equal(e?.content, `窓口からの依頼（D-1・${t.id}）:\n公開して`);
	assert.deepEqual(e?.meta, { from: "concierge", dispatch: "D-1", task: t.id });
	assert.equal((await s.dispatch()).dispatch, "D-2");
	assert.equal(s.outbox("live")[1]?.content, "窓口からの依頼（D-2）:\n公開して");
});

test("T1b: 不正な task_id では何も残らず、出し直すと D-番号が 1 つだけ増える", async () => {
	const s = setup();
	const otherTask = s.task("other");
	writeFileSync(path.join(s.home, "tasks", "T-0099.md"), "壊れた");
	for (const [id, msg] of [
		["T-998", "がありません"],
		["X-1", "がありません"],
		[otherTask.id, "一致しません"],
		["T-0099", "がありません"],
	] as const) {
		await assert.rejects(s.dispatch(id), (e: Error) => e.message.includes(msg), id);
	}
	assert.equal(readdirSync(s.home).includes("dispatches.json"), false);
	assert.deepEqual(s.outbox("live"), []);
	const t = s.task();
	assert.equal((await s.dispatch(t.id)).dispatch, "D-1");
});

test("T1b(5): 台帳の一言の失敗は warning にして、依頼は記録・配送済みのまま", async () => {
	const s = setup();
	const t = s.task();
	const real = s.engine.ledger.updateTask.bind(s.engine.ledger);
	s.engine.ledger.updateTask = () => {
		throw new Error("disk");
	};
	const r = await s.dispatch(t.id);
	s.engine.ledger.updateTask = real;
	assert.equal(r.dispatch, "D-1");
	assert.match(r.warning ?? "", /台帳への記録に失敗/);
	assert.equal(s.outbox("live").length, 1);
});

test("T2: info＋dispatch は 1 件投稿されて依頼を閉じ、窓口へ dispatch-done が届く。T3: 2 回目は投稿されない", async () => {
	const s = setup();
	await s.dispatch();
	const r = await s.info("D-1");
	assert.deepEqual(r.dispatch, { id: "D-1", result: "closed" });
	assert.equal(s.notices().length, 1);
	assert.equal(s.item("D-1").closedBy, "info");
	assert.equal(s.item("D-1").post.by, "info");
	assert.equal(s.item("D-1").post.state, "sent");
	assert.equal(s.toConcierge("dispatch-done").length, 1);
	const again = await s.info("D-1");
	assert.equal(again.dispatch.result, "already-closed");
	assert.equal(s.notices().length, 1);
});

test("T3b: マージで閉じた依頼への後着の info は 1 回だけ投稿される。窓口で閉じた依頼でも同じ", async () => {
	const s = setup();
	const t = s.task("live", { pr: "34" });
	await s.dispatch(t.id);
	await s.engine.call(s.cli, "notify", {
		project: "live",
		event: "phase",
		phase: "done",
		issue: "12",
		pr: "34",
		title: "公開作業",
		url: "u",
	});
	assert.equal(s.item("D-1").closedBy, "merge");
	assert.equal(s.merges().length, 1);
	assert.equal((await s.info("D-1")).dispatch.result, "late-posted");
	assert.equal(s.item("D-1").post.by, "late");
	assert.equal((await s.info("D-1")).dispatch.result, "already-closed");
	assert.equal(s.notices().length, 1);
	assert.equal(s.merges().length, 1);
	// 窓口で閉じた依頼
	await s.dispatch();
	await s.engine.call(s.concierge, "dispatch_close", { id: "D-2" });
	assert.equal((await s.info("D-2")).dispatch.result, "late-posted");
	assert.equal(s.notices().length, 2);
});

test("T4: 未知・別プロジェクトの D-番号は投稿されるが依頼は変わらない", async () => {
	const s = setup();
	await s.dispatch();
	assert.equal((await s.info("D-99")).dispatch.result, "unknown");
	assert.equal((await s.info("D-1", "other")).dispatch.result, "unknown");
	assert.equal(s.notices().length, 2);
	assert.equal(s.item("D-1").status, "open");
	assert.equal(s.item("D-1").post, undefined);
});

test("T5: 台帳の完了だけで info が無ければ 2 分後に engine が 1 回投稿して閉じる。以後の info は投稿されない", async () => {
	const s = setup();
	const t = s.pendingTask();
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", {
		task_id: t.id,
		status: "done",
		postMerge: "confirmed",
		note: "公開した",
	});
	assert.ok(s.item("D-1").ledgerDoneAt);
	s.clock.now = T0 + 1 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 0);
	s.clock.now = T0 + 2 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 1);
	assert.equal(s.item("D-1").closedBy, "engine");
	assert.equal(s.item("D-1").post.state, "sent");
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 1);
	assert.equal((await s.info("D-1")).dispatch.result, "already-closed");
	assert.equal(s.notices().length, 1);
});

test("T6: 猶予内に worker の info が来れば、worker の投稿 1 件だけになる", async () => {
	const s = setup();
	const t = s.pendingTask();
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "done", postMerge: "confirmed", note: "n" });
	await s.info("D-1");
	s.clock.now = T0 + 5 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 1);
	assert.equal(s.item("D-1").closedBy, "info");
});

test("T7: PR ありのマージ完了は同じ notify の中で依頼を閉じ、お知らせは出ない。窓口の task_update の done は投稿せず閉じる", async () => {
	const s = setup();
	const t = s.task("live", { pr: "34" });
	await s.dispatch(t.id);
	await s.engine.call(s.cli, "notify", {
		project: "live",
		event: "phase",
		phase: "done",
		issue: "12",
		pr: "34",
		title: "公開作業",
		url: "u",
	});
	assert.equal(s.item("D-1").closedBy, "merge");
	assert.equal(s.merges().length, 1);
	s.clock.now = T0 + 31 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 0);
	const t2 = s.task();
	await s.dispatch(t2.id);
	await s.engine.call(s.concierge, "task_update", { id: t2.id, status: "done" });
	assert.equal(s.item("D-2").closedBy, "concierge");
	assert.equal(s.notices().length, 0);
});

test("T7b: report(done, pr) が先で phase done が後でも、マージ完了の直後に閉じる", async () => {
	const s = setup();
	const t = s.task();
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "done", pr: "34", note: "完了" });
	assert.equal(s.item("D-1").mergePr, "34");
	assert.equal(s.item("D-1").status, "open");
	s.clock.now = T0 + 10 * MIN;
	const phase = () =>
		s.engine.call(s.cli, "notify", {
			project: "live",
			event: "phase",
			phase: "done",
			issue: "12",
			pr: "34",
			title: "公開作業",
			url: "u",
		});
	await phase();
	assert.equal(s.item("D-1").closedBy, "merge");
	assert.equal(s.merges().length, 1);
	s.clock.now = T0 + 31 * MIN;
	await s.engine.dispatchTick();
	await phase();
	assert.equal(s.merges().length, 1);
	assert.equal(s.notices().length, 0);
});

test("T7c: マージの保証が無い done は 30 分後に保険の info が 1 件出る。sent 済みの PR はその場で閉じる", async () => {
	const s = setup();
	const t = s.task();
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "done", pr: "7", note: "調査結果の PR" });
	s.clock.now = T0 + 29 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 0);
	s.clock.now = T0 + 30 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 1);
	assert.match(s.notices()[0]?.content ?? "", /PR #7/);
	assert.match(s.notices()[0]?.content ?? "", /マージ完了の通知は確認できていません/);
	assert.equal(s.item("D-1").closedBy, "engine");
	// merge-posts が sent の PR（先にマージ完了が出た）
	const t2 = s.task("live", { pr: "8" });
	await s.engine.call(s.cli, "notify", {
		project: "live",
		event: "phase",
		phase: "done",
		issue: "12",
		pr: "8",
		title: "x",
		url: "u",
	});
	assert.equal(s.merges().length, 1);
	const t3 = s.task("live", { pr: "8" });
	await s.dispatch(t3.id);
	await s.engine.call(s.worker(), "report", { task_id: t3.id, status: "done" });
	assert.equal(s.item("D-2").closedBy, "merge");
	assert.equal(t2.id !== t3.id, true);
});

test("T8: 30 分で窓口へ一覧が 1 回。一覧が同じなら送り直さず、変わって前回から 30 分たてば送る", async () => {
	const s = setup();
	await s.dispatch(undefined, "live", "最初の依頼");
	s.clock.now = T0 + 29 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.toConcierge("dispatch-overdue").length, 0);
	s.clock.now = T0 + 30 * MIN;
	await s.engine.dispatchTick();
	const sent = s.toConcierge("dispatch-overdue");
	assert.equal(sent.length, 1);
	assert.match(sent[0]?.content ?? "", /D-1 \[live\] 最初の依頼（30 分）/);
	const listed = (await s.engine.call(s.concierge, "dispatches_list", {})) as { elapsedMinutes: number }[];
	assert.equal(listed[0]?.elapsedMinutes, 30);
	for (const m of [31, 59, 60]) {
		s.clock.now = T0 + m * MIN;
		await s.engine.dispatchTick();
	}
	assert.equal(s.toConcierge("dispatch-overdue").length, 1);
	s.clock.now = T0 + 61 * MIN;
	await s.dispatch(undefined, "live", "二つ目");
	s.clock.now = T0 + 91 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.toConcierge("dispatch-overdue").length, 2);
});

test("T9: 送信記録は再起動後も残り、設定の overdueMinutes で閾値が変わる", async () => {
	const s = setup(10);
	await s.dispatch();
	s.clock.now = T0 + 10 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.toConcierge("dispatch-overdue").length, 1);
	const again = setup(10, s.home);
	again.clock.now = T0 + 40 * MIN;
	await again.engine.dispatchTick();
	assert.equal(again.toConcierge("dispatch-overdue").length, 1);
});

test("T15: dispatches_list は worker を自分のプロジェクトに絞り、窓口と CLI は全体を返す", async () => {
	const s = setup();
	await s.dispatch(undefined, "live");
	await s.dispatch(undefined, "other");
	await s.info("D-1");
	const w = (await s.engine.call(s.worker(), "dispatches_list", { all: true })) as { id: string }[];
	assert.deepEqual(
		w.map((d) => d.id),
		["D-1"],
	);
	await assert.rejects(s.engine.call(s.worker(), "dispatches_list", { project: "other" }));
	assert.ok(await s.engine.call(s.worker(), "dispatches_list", { project: "live" }));
	const c = (await s.engine.call(s.concierge, "dispatches_list", {})) as { id: string }[];
	assert.deepEqual(
		c.map((d) => d.id),
		["D-2"],
	);
	const all = (await s.engine.call(s.cli, "dispatches_list", { all: true })) as { id: string }[];
	assert.deepEqual(
		all.map((d) => d.id),
		["D-1", "D-2"],
	);
	assert.deepEqual(
		await s.engine.call(s.cli, "dispatches_list", { project: "other" }),
		[(await s.engine.call(s.concierge, "dispatches_list", { project: "other" })) as unknown[]].flat(),
	);
});

test("T16: dispatch_close は投稿せずに閉じ、再実行は変更なし。worker は使えない", async () => {
	const s = setup();
	await s.dispatch();
	await s.dispatch();
	await s.engine.call(s.concierge, "dispatch_close", { id: "D-1", note: "不要" });
	assert.equal(s.item("D-1").closedBy, "concierge");
	await s.engine.call(s.cli, "dispatch_close", { id: "D-2" });
	assert.equal(s.item("D-2").closedBy, "concierge");
	assert.equal(s.calls.length, 0);
	const before = readFileSync(path.join(s.home, "dispatches.json"), "utf8");
	const r = (await s.engine.call(s.concierge, "dispatch_close", { id: "D-1" })) as { result: string };
	assert.equal(r.result, "already-closed");
	assert.equal(readFileSync(path.join(s.home, "dispatches.json"), "utf8"), before);
	await assert.rejects(s.engine.call(s.concierge, "dispatch_close", { id: "D-9" }));
	await assert.rejects(s.engine.call(s.worker(), "dispatch_close", { id: "D-1" }), /窓口だけ/);
});

test("T17: ledgerDoneAt がある依頼は滞留の一覧に入らない", async () => {
	const s = setup();
	const t = s.task();
	await s.dispatch(t.id);
	await s.dispatch(undefined, "live", "別件");
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "done", pr: "7" });
	s.clock.now = T0 + 29 * MIN;
	await s.engine.dispatchTick();
	s.clock.now = T0 + 30 * MIN;
	await s.engine.dispatchTick();
	const body = s.toConcierge("dispatch-overdue")[0]?.content ?? "";
	assert.match(body, /D-2/);
	assert.doesNotMatch(body, /D-1/);
});

test("T18: 保険の投稿の失敗は failed にして再送せず、その後の worker の info は投稿される", async () => {
	const s = setup();
	const t = s.pendingTask();
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", {
		task_id: t.id,
		status: "done",
		postMerge: "confirmed",
		note: "公開確認",
	});
	let attempts = 0;
	s.hooks.send = async () => {
		attempts++;
		throw new Error("Discord down");
	};
	s.clock.now = T0 + 2 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.item("D-1").post.state, "failed");
	assert.equal(s.item("D-1").closedBy, "engine");
	assert.equal(s.toConcierge("dispatch-done").length, 1);
	await s.engine.dispatchTick();
	assert.equal(attempts, 1);
	s.hooks.send = null;
	assert.equal((await s.info("D-1")).dispatch.result, "late-posted");
	assert.equal(s.item("D-1").post.by, "late");
	assert.equal(s.notices().length, 1);
});

test("T19: 閉じて 7 日たった記録は次の保存で消え、投稿中の記録は残る。消えた D-番号の info は unknown", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle-"));
	let now = new Date(T0);
	const l = new Ledger(dir, () => now);
	const base = { project: "live", taskId: "", text: "t", createdAt: new Date(T0).toISOString() };
	for (let i = 0; i < 3; i++) l.addDispatch(base);
	const f = l.strictDispatches();
	const closedAt = new Date(T0).toISOString();
	f.items[0] = { ...f.items[0], status: "closed", closedAt, closedBy: "info" } as (typeof f.items)[0];
	f.items[1] = { ...f.items[1], status: "closed", closedAt, closedBy: "info" } as (typeof f.items)[0];
	f.items[2] = {
		...f.items[2],
		status: "closed",
		closedAt,
		closedBy: "info",
		post: { by: "info", state: "claimed", token: "x", claimedAt: closedAt },
	} as (typeof f.items)[0];
	l.saveDispatches(f);
	now = new Date(T0 + 6 * 86_400_000 + 23 * 3_600_000);
	l.saveDispatches(l.strictDispatches());
	assert.equal(l.strictDispatches().items.length, 3);
	now = new Date(T0 + 7 * 86_400_000 + MIN);
	l.saveDispatches(l.strictDispatches());
	assert.deepEqual(
		l.strictDispatches().items.map((d) => d.id),
		["D-3"],
	);
});

test("T20: 壊れた dispatches.json は上書きされず、dispatch・info・完了・巡回は本来の仕事を続ける", async () => {
	const s = setup();
	const bad = '{"version":1,"seq":1,"items":{}}';
	writeFileSync(path.join(s.home, "dispatches.json"), bad);
	const t = s.pendingTask();
	const r = await s.dispatch(t.id);
	assert.equal(r.dispatch, null);
	assert.match(r.warning ?? "", /記録していません/);
	assert.equal(s.outbox("live")[0]?.content, `窓口からの依頼（${t.id}）:\n公開して`);
	assert.equal((await s.info("D-1")).dispatch.result, "unknown");
	assert.equal(s.notices().length, 1);
	await s.engine.call(s.worker(), "report", {
		task_id: t.id,
		status: "done",
		postMerge: "confirmed",
		note: "公開確認",
	});
	s.clock.now = T0 + 60 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.toConcierge("dispatch-overdue").length, 0);
	assert.equal(readFileSync(path.join(s.home, "dispatches.json"), "utf8"), bad);
	await assert.rejects(s.engine.call(s.concierge, "dispatches_list", {}));
	for (const broken of ["{", '{"version":1,"seq":1,"items":[{"id":"D-1","status":"x"}]}']) {
		writeFileSync(path.join(s.home, "dispatches.json"), broken);
		assert.throws(() => s.engine.ledger.strictDispatches());
	}
});

test("T21: dispatch の形式・event・body の不正は投稿も台帳の変更もせず拒否される", async () => {
	const s = setup();
	await s.dispatch();
	const before = readFileSync(path.join(s.home, "dispatches.json"), "utf8");
	const base = { project: "live", title: "t", url: "u", body: "b" };
	for (const bad of [
		{ ...base, event: "info", dispatch: "abc" },
		{ ...base, event: "info", dispatch: "D-0" },
		{ ...base, event: "info", dispatch: "D-1x" },
		{ ...base, event: "merged", dispatch: "D-1" },
		{ ...base, event: "info", dispatch: "D-1", body: "" },
	])
		await assert.rejects(s.engine.call(s.cli, "notify", bad));
	assert.equal(s.calls.length, 0);
	assert.equal(readFileSync(path.join(s.home, "dispatches.json"), "utf8"), before);
});

test("T22: engine 停止後の dispatchTick は何も送らない", async () => {
	const s = setup();
	await s.engine.start();
	await s.dispatch();
	await s.engine.stop();
	s.clock.now = T0 + 60 * MIN;
	const before = readFileSync(path.join(s.home, "dispatches.json"), "utf8");
	await s.engine.dispatchTick();
	assert.equal(s.toConcierge("dispatch-overdue").length, 0);
	assert.equal(readFileSync(path.join(s.home, "dispatches.json"), "utf8"), before);
});

test("T23: 同時の info は 1 件だけ投稿し、失敗は予約を戻し、中断した予約は unknown になる", async () => {
	const s = setup();
	await s.dispatch();
	await s.dispatch();
	const gate: { release: () => void } = { release: () => {} };
	s.hooks.send = () =>
		new Promise<void>((r) => {
			gate.release = r;
		});
	const a = s.info("D-1");
	const b = await s.info("D-1");
	assert.equal(b.dispatch.result, "already-closed");
	gate.release();
	assert.equal((await a).dispatch.result, "closed");
	assert.equal(s.notices().length, 1);
	// 失敗は戻る
	s.hooks.send = async () => {
		throw new Error("down");
	};
	await assert.rejects(s.info("D-2"));
	assert.equal(s.item("D-2").status, "open");
	assert.equal(s.item("D-2").post, undefined);
	s.hooks.send = null;
	assert.equal((await s.info("D-2")).dispatch.result, "closed");
	// 中断
	await s.dispatch();
	const f = s.file();
	const d3 = f.items.find((d: { id: string }) => d.id === "D-3");
	d3.status = "closed";
	d3.closedBy = "info";
	d3.post = { by: "info", state: "claimed", token: "dead", claimedAt: new Date(T0).toISOString() };
	writeFileSync(path.join(s.home, "dispatches.json"), JSON.stringify(f));
	const before = s.calls.length;
	await s.engine.dispatchTick();
	assert.equal(s.calls.length, before);
	assert.equal(s.item("D-3").post.state, "unknown");
	const unknownNotes = () => s.toConcierge("dispatch-done").filter((e) => e.content.includes("不明"));
	assert.equal(unknownNotes().length, 1);
	await s.engine.dispatchTick();
	assert.equal(unknownNotes().length, 1);
	assert.equal((await s.info("D-3")).dispatch.result, "already-closed");
});

test("T24: 完了済みのタスクへの依頼は warning を返し、誤った完了通知を出さず、滞留の一覧と worker の info で扱う", async () => {
	for (const extra of [{}, { pr: "5" }] as Record<string, string>[]) {
		const s = setup();
		const t = s.task("live", extra);
		s.engine.ledger.updateTask(t.id, { status: "done" });
		const r = await s.dispatch(t.id);
		assert.match(r.warning ?? "", /完了済み/);
		assert.equal(s.item("D-1").ledgerDoneAt, undefined);
		assert.equal(s.item("D-1").mergePr, undefined);
		for (const m of [2, 31]) {
			s.clock.now = T0 + m * MIN;
			await s.engine.dispatchTick();
		}
		assert.equal(s.notices().length, 0);
		assert.match(s.toConcierge("dispatch-overdue")[0]?.content ?? "", /D-1/);
		assert.equal((await s.info("D-1")).dispatch.result, "closed");
		await s.engine.dispatchTick();
		assert.equal(s.notices().length, 1);
	}
	// 戻して再び done にすれば保険の対象になる
	const s = setup();
	const t = s.task();
	s.engine.ledger.updateTask(t.id, { status: "done" });
	await s.dispatch(t.id);
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "ai-working" });
	await s.engine.call(s.worker(), "report", { task_id: t.id, status: "done", note: "再完了" });
	assert.ok(s.item("D-1").ledgerDoneAt);
	s.clock.now = T0 + 2 * MIN;
	await s.engine.dispatchTick();
	assert.equal(s.notices().length, 1);
});
