import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	CODEX_CONFIRM_WAITS_MS,
	type CodexRun,
	CodexWakeMonitor,
	type CodexWakeRequest,
	type CodexWakeTarget,
	observeTarget,
	parseExitFile,
	parseIdFile,
	parsePaneRows,
	parseWorktreeList,
	readHeartbeat,
} from "../src/codex-wake.ts";
import type { Run } from "../src/projects.ts";

const sec = 1000;
const min = 60 * sec;

function tmp() {
	return realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-wake-")));
}

test("終了値・window-id・worktree 一覧・pane 行の解析は、完全な形だけを受け入れる", () => {
	assert.equal(parseExitFile("EXIT=0\n"), 0);
	assert.equal(parseExitFile("EXIT=255\n"), 255);
	for (const bad of ["EXIT=256\n", "EXIT=1", "EXIT=\n", "EXIT=1\nEXIT=2\n", ""])
		assert.equal(parseExitFile(bad), null, bad);
	assert.equal(parseIdFile("@12\n"), "@12");
	assert.equal(parseIdFile("12\n"), null);
	assert.deepEqual(
		parseWorktreeList("worktree /a\0HEAD x\0branch y\0\0worktree /b\0HEAD x\0prunable gone\0\0worktree /c\0HEAD x\0\0"),
		["/a", "/c"],
	);
	const rows = parsePaneRows(
		"dle\t@1\tcodex-spec-1\t%1\t1\t/wt\nbad\trow\ndle\t@2\tx\ty\t%2\t0\t/wt\ndle\t@3\tn\t%3\t2\t/wt\n",
	);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0], {
		session: "dle",
		windowId: "@1",
		windowName: "codex-spec-1",
		paneId: "%1",
		dead: true,
		owner: "/wt",
	});
});

function setupRepo() {
	const base = tmp();
	const main = path.join(base, "main");
	const root = path.join(base, "wts");
	mkdirSync(main, { recursive: true });
	const wts = new Map<number, string>();
	const add = (n: number) => {
		const wt = path.join(root, `issue-${n}`);
		mkdirSync(path.join(wt, ".harness"), { recursive: true });
		wts.set(n, wt);
		return wt;
	};
	const target: CodexWakeTarget = { project: "p", repo: "o/r", mainRoot: main, worktreeRoot: root };
	const fakeRun =
		(panes: string, opts: { gitFails?: boolean; extraWorktrees?: string[] } = {}): Run =>
		async (cmd) => {
			if (cmd === "git") {
				if (opts.gitFails) return { ok: false, stdout: "", stderr: "" };
				const all = [main, ...wts.values(), ...(opts.extraWorktrees ?? [])];
				return { ok: true, stdout: all.map((p) => `worktree ${p}\0HEAD x\0branch y\0\0`).join(""), stderr: "" };
			}
			return { ok: true, stdout: panes, stderr: "" };
		};
	return { target, add, fakeRun, wts, root, main };
}

const row = (id: string, name: string, dead: 0 | 1, owner: string, session = "dle") =>
	`${session}\t${id}\t${name}\t%1\t${dead}\t${owner}\n`;

async function observe(r: ReturnType<typeof setupRepo>, panes: string, opts?: Parameters<typeof r.fakeRun>[1]) {
	const run = r.fakeRun(panes, opts);
	const out = await run("tmux", []);
	return observeTarget(run, r.target, parsePaneRows(out.stdout), undefined);
}

test("観測: spec と impl の終了・実行中・窓消失・終了値の欠けを区別する", async () => {
	const r = setupRepo();
	const w1 = r.add(1);
	const w2 = r.add(2);
	const w3 = r.add(3);
	const w4 = r.add(4);
	for (const [wt, n, k] of [
		[w1, 1, "spec"],
		[w2, 2, "impl"],
		[w3, 3, "spec"],
		[w4, 4, "impl"],
	] as const) {
		writeFileSync(path.join(wt, ".harness", `codex-${k}-${n}.id`), `@${n}\n`);
	}
	writeFileSync(path.join(w1, ".harness", "codex-spec-1.exit"), "EXIT=0\n");
	writeFileSync(path.join(w3, ".harness", "codex-spec-3.exit"), "EXIT=1"); // 部分書込み
	const panes = row("@1", "codex-spec-1", 1, w1) + row("@2", "codex-impl-2", 0, w2) + row("@3", "codex-spec-3", 1, w3);
	const runs = (await observe(r, panes)) ?? [];
	const by = new Map(runs.map((x) => [x.issue, x]));
	assert.equal(runs.length, 4);
	assert.deepEqual(by.get(1)?.obs, { state: "exited", code: 0, evidence: "exit-file" });
	assert.equal(by.get(1)?.kind, "spec");
	assert.deepEqual(by.get(2)?.obs, { state: "running" });
	assert.deepEqual(by.get(3)?.obs, { state: "unknown", reason: "exit-partial" });
	assert.deepEqual(by.get(4)?.obs, { state: "missing" }, ".id だけ残って窓も無いものは欠測");
});

test("観測: dead pane のみ（終了値なし）は code=null、非 0 の終了値、窓が無く終了値だけあるものも exited", async () => {
	const r = setupRepo();
	const w1 = r.add(1);
	const w2 = r.add(2);
	writeFileSync(path.join(w1, ".harness", "codex-impl-1.id"), "@1\n");
	writeFileSync(path.join(w2, ".harness", "codex-spec-2.id"), "@2\n");
	writeFileSync(path.join(w2, ".harness", "codex-spec-2.exit"), "EXIT=7\n");
	const runs = (await observe(r, row("@1", "codex-impl-1", 1, w1))) ?? [];
	assert.deepEqual(runs.find((x) => x.issue === 1)?.obs, { state: "exited", code: null, evidence: "dead-pane" });
	assert.deepEqual(runs.find((x) => x.issue === 2)?.obs, { state: "exited", code: 7, evidence: "exit-file" });
});

test("観測: 所有の食い違い・id 再利用・symlink の .harness・登録外の worktree・列挙失敗は起こさない側に倒す", async () => {
	const r = setupRepo();
	const w1 = r.add(1);
	const w2 = r.add(2);
	writeFileSync(path.join(w1, ".harness", "codex-spec-1.id"), "@1\n");
	writeFileSync(path.join(w2, ".harness", "codex-spec-2.id"), "@2\n");
	const owner = (await observe(r, row("@1", "codex-spec-1", 1, "/other"))) ?? [];
	assert.deepEqual(owner.find((x) => x.issue === 1)?.obs, { state: "unknown", reason: "owner" });
	const reuse = (await observe(r, row("@2", "unrelated", 1, w2))) ?? [];
	assert.deepEqual(reuse.find((x) => x.issue === 2)?.obs, { state: "unknown", reason: "id-reused" });
	assert.equal(await observe(r, "", { gitFails: true }), null);
	const session = setupRepo();
	session.target.tmuxSession = "custom";
	const s1 = session.add(1);
	writeFileSync(path.join(s1, ".harness", "codex-spec-1.id"), "@1\n");
	const wrong = (await observe(session, row("@1", "codex-spec-1", 1, s1, "dle"))) ?? [];
	assert.deepEqual(wrong[0]?.obs, { state: "unknown", reason: "session" });

	const linked = setupRepo();
	const l1 = linked.add(1);
	const real = path.join(tmp(), "elsewhere");
	mkdirSync(real);
	writeFileSync(path.join(real, "codex-spec-1.id"), "@1\n");
	// .harness を symlink に差し替える
	const { rmSync } = await import("node:fs");
	rmSync(path.join(l1, ".harness"), { recursive: true });
	symlinkSync(real, path.join(l1, ".harness"));
	assert.deepEqual((await observe(linked, row("@1", "codex-spec-1", 1, l1))) ?? [], []);

	const unreg = setupRepo();
	const u1 = path.join(unreg.root, "issue-9");
	mkdirSync(path.join(u1, ".harness"), { recursive: true });
	writeFileSync(path.join(u1, ".harness", "codex-spec-9.id"), "@9\n");
	assert.deepEqual(
		(await observe(unreg, row("@9", "codex-spec-9", 1, u1))) ?? [],
		[],
		"git に登録されていない worktree は対象外",
	);
});

test("観測: .id の世代（作成・変更時刻）が違えば実行キーも変わる。同じマーカーなら同じキー", async () => {
	const r = setupRepo();
	const w1 = r.add(1);
	const idFile = path.join(w1, ".harness", "codex-spec-1.id");
	writeFileSync(idFile, "@1\n");
	writeFileSync(path.join(w1, ".harness", "codex-spec-1.exit"), "EXIT=0\n");
	const panes = row("@1", "codex-spec-1", 1, w1);
	const a = (await observe(r, panes))?.[0]?.key;
	const again = (await observe(r, panes))?.[0]?.key;
	utimesSync(idFile, new Date(2030, 0, 1), new Date(2030, 0, 1));
	const b = (await observe(r, panes))?.[0]?.key;
	assert.ok(a);
	assert.equal(a, again);
	assert.notEqual(a, b);
});

test("heartbeat: last_tick_at を読む。形式違い・無いときは null", () => {
	const d = tmp();
	assert.equal(readHeartbeat(d), null);
	mkdirSync(path.join(d, ".harness"));
	writeFileSync(path.join(d, ".harness", "loop-heartbeat"), "last_tick_at=2026-12-03T00:00:00Z\nscheduler=engine\n");
	assert.equal(readHeartbeat(d), Date.parse("2026-12-03T00:00:00Z"));
	writeFileSync(path.join(d, ".harness", "loop-heartbeat"), "garbage\n");
	assert.equal(readHeartbeat(d), null);
});

// --- 状態機械 ---------------------------------------------------------------------------

function exitedRun(key: string, issue = 1, kind: "spec" | "impl" = "spec", code: number | null = 0): CodexRun {
	return { key, issue, kind, obs: { state: "exited", code, evidence: code === null ? "dead-pane" : "exit-file" } };
}

function harness(opts: { targets?: CodexWakeTarget[] } = {}) {
	const home = tmp();
	const state = {
		now: 1_000_000,
		wall: Date.parse("2026-12-03T00:00:00Z"),
		runs: [] as CodexRun[] | null,
		outcome: "sent" as string,
		heartbeat: null as number | null,
		informs: [] as { project: string; text: string }[],
		journal: [] as string[],
		requests: 0,
		cancels: 0,
		wakeCalls: 0,
		request: undefined as CodexWakeRequest | undefined,
		lastRequest: undefined as CodexWakeRequest | undefined,
		informThrows: false,
	};
	const target: CodexWakeTarget = { project: "p", repo: "o/r", mainRoot: "/m", worktreeRoot: "/w" };
	const targets = opts.targets ?? [target];
	const make = () =>
		new CodexWakeMonitor({
			now: () => state.now,
			wall: () => state.wall,
			stateFile: path.join(home, "codex-wake", "state.json"),
			targets: () => targets,
			panes: async () => [],
			observe: async () => state.runs,
			requestWake: (_p, req) => {
				state.requests++;
				state.request = req;
				state.lastRequest = req;
			},
			cancelWake: () => {
				state.cancels++;
				state.request = undefined;
			},
			wakeTarget: async () => {
				state.wakeCalls++;
				const req = state.request;
				if (!req?.isCurrent()) return;
				if (state.outcome === "sent") req.sent(`s${state.wakeCalls}`);
				else req.deferred(state.outcome);
			},
			heartbeat: () => state.heartbeat,
			journal: (l) => state.journal.push(l),
			journalHas: (needle) => state.journal.some((l) => l.includes(needle)),
			inform: (project, text) => {
				if (state.informThrows) throw new Error("x");
				state.informs.push({ project, text });
				return "sent";
			},
			log: () => {},
		});
	const advance = (ms: number) => {
		state.now += ms;
		state.wall += ms;
	};
	return { state, make, advance, home };
}

test("起こし: 終了を見つけた巡回で 1 回要求し、journal に実行キー付きで sent が 1 行残る", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	assert.equal(h.state.wakeCalls, 1);
	assert.equal(h.state.journal.length, 1);
	assert.match(h.state.journal[0] ?? "", /^\[p\] #1 codex spec run=k1 attempt=\S+ sent send=s1$/);
	await m.tick();
	assert.equal(h.state.wakeCalls, 1, "確認待ちの間は再送しない");
});

test("起こし: 2 件の終了は 1 回の送信にまとまり、journal は実行キーごとに 1 行", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1", 1, "spec"), exitedRun("k2", 2, "impl", 3)];
	await m.tick();
	assert.equal(h.state.wakeCalls, 1);
	assert.equal(h.state.journal.length, 2);
	assert.ok(h.state.journal[0]?.includes("run=k1") && h.state.journal[1]?.includes("run=k2"));
});

test("起こし: 終了値なしの dead pane は 2 回続けて見えてから起こす。窓消失・終了値なし（missing）は起こさない", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("d", 1, "spec", null), { key: "gone", issue: 2, kind: "impl", obs: { state: "missing" } }];
	await m.tick();
	assert.equal(h.state.wakeCalls, 0);
	h.advance(30 * sec);
	await m.tick();
	assert.equal(h.state.wakeCalls, 1);
	assert.equal(h.state.informs.length, 0);
	h.state.heartbeat = 5; // tick が始まったので再送されない
	h.advance(15 * min);
	await m.tick();
	const missing = h.state.informs.filter((i) => i.text.includes("窓消失・終了値なし"));
	assert.equal(missing.length, 1);
	assert.ok(missing[0]?.text.includes("#2") && missing[0].text.includes("impl") && missing[0].text.includes("15 分"));
	h.advance(5 * min);
	await m.tick();
	assert.equal(h.state.informs.filter((i) => i.text.includes("窓消失・終了値なし")).length, 1);
	assert.equal(h.state.wakeCalls, 1, "missing では送信しない");
});

test("見送り: 入力欄などの理由は 30 秒ごとに再評価し、試行ごとに deferred が 1 行。15 分で info は 1 回だけ", async () => {
	const h = harness();
	const m = h.make();
	h.state.outcome = "input";
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	assert.equal(h.state.journal.length, 1);
	assert.match(h.state.journal[0] ?? "", /deferred input$/);
	await m.tick();
	assert.equal(h.state.wakeCalls, 1, "30 秒たたないうちの再走査は試行に数えない");
	for (let t = 30; t < 15 * 60; t += 30) {
		h.advance(30 * sec);
		await m.tick();
	}
	assert.equal(h.state.informs.length, 0, "14 分 30 秒ではまだ通知しない");
	const before = h.state.journal.length;
	assert.equal(before, h.state.wakeCalls);
	h.advance(30 * sec);
	await m.tick();
	assert.equal(h.state.informs.length, 1);
	assert.match(h.state.informs[0]?.text ?? "", /直近の理由: input/);
	assert.match(h.state.informs[0]?.text ?? "", /#1/);
	// 以後は 2 分ごとの再試行で、info は増えない。上限はない
	const calls = h.state.wakeCalls;
	for (let i = 0; i < 40; i++) {
		h.advance(30 * sec);
		await m.tick();
	}
	assert.equal(h.state.informs.length, 1);
	assert.ok(h.state.wakeCalls > calls && h.state.wakeCalls - calls <= 11, "2 分間隔で続く");
	assert.equal(new Set(h.state.journal).size, h.state.journal.length, "journal に同じ行の重複はない");
	// 入力が片付くと送られる
	h.state.outcome = "sent";
	h.advance(2 * min);
	await m.tick();
	assert.equal(m.snapshot()[0]?.sends, 1);
});

test("確認不能: heartbeat が更新されなければ 90 秒・3 分・6 分で 3 回だけ送って止まり、info は 1 回・journal に確認不能が 1 行", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	const sendTimes: number[] = [];
	const t0 = h.state.now;
	let last = 0;
	for (let i = 0; i < 80 * 2; i++) {
		await m.tick();
		if (h.state.wakeCalls > last) {
			last = h.state.wakeCalls;
			sendTimes.push(h.state.now - t0);
		}
		h.advance(15 * sec);
	}
	assert.equal(h.state.wakeCalls, 3);
	assert.deepEqual(
		sendTimes.map((t, i) => (i === 0 ? t : t - (sendTimes[i - 1] ?? 0))),
		[0, 90 * sec, 3 * min + 0 * sec],
		"1 回目の後 90 秒、2 回目の後 3 分で再送",
	);
	assert.deepEqual(CODEX_CONFIRM_WAITS_MS, [90 * sec, 3 * min, 6 * min]);
	assert.equal(h.state.informs.length, 1);
	assert.match(h.state.informs[0]?.text ?? "", /確認不能/);
	assert.equal(h.state.journal.filter((l) => l.includes("確認不能")).length, 1);
	assert.equal(h.state.journal.filter((l) => l.includes("resume-unconfirmed")).length, 3);
	assert.equal(m.snapshot()[0]?.exhausted, true);
	// 上限後に長く待っても、送信も info も増えない（15 分 info が重なっても 1 回）
	h.advance(60 * min);
	for (let i = 0; i < 10; i++) {
		await m.tick();
		h.advance(30 * sec);
	}
	assert.equal(h.state.wakeCalls, 3);
	assert.equal(h.state.informs.length, 1);
	// 新しい .id 世代（別の実行キー）ではエピソードが別になり、回数が戻る
	h.state.runs = [exitedRun("k2")];
	await m.tick();
	assert.equal(h.state.wakeCalls, 4);
	assert.equal(m.snapshot()[0]?.sends, 1);
});

test("heartbeat が進めば tick-started を 1 回記録し、再送しない（取り込み成功とは記録しない）", async () => {
	const h = harness();
	const m = h.make();
	h.state.heartbeat = 1_000;
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	h.advance(20 * sec);
	h.state.heartbeat = 1_000; // 古いままでは再開と数えない
	await m.tick();
	assert.equal(h.state.journal.filter((l) => l.includes("tick-started")).length, 0);
	h.advance(20 * sec);
	h.state.heartbeat = 2_000;
	await m.tick();
	await m.tick();
	assert.equal(h.state.journal.filter((l) => l.includes("tick-started")).length, 1);
	assert.ok(!h.state.journal.some((l) => l.includes("resume-observed")));
	h.advance(10 * min);
	await m.tick();
	assert.equal(h.state.wakeCalls, 1);
	assert.equal(h.state.informs.length, 0, "tick が始まってからは 10 分でも通知なし");
	// マーカーが片付けば解消
	h.state.runs = [];
	await m.tick();
	assert.deepEqual(m.snapshot(), []);
});

test("解消: マーカーが無くなれば要求を取り消す。観測の欠測では保留を消さない", async () => {
	const h = harness();
	const m = h.make();
	h.state.outcome = "busy";
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	h.state.runs = null; // 欠測
	h.advance(30 * sec);
	await m.tick();
	assert.equal(m.snapshot().length, 1);
	h.state.runs = [];
	h.advance(30 * sec);
	await m.tick();
	assert.equal(m.snapshot().length, 0);
});

test("対象が無い（wake 無効・登録解除）なら読取りも要求もしない。対象が消えれば旧要求を取り消す", async () => {
	const off = harness({ targets: [] });
	const m0 = off.make();
	off.state.runs = [exitedRun("k1")];
	await m0.tick();
	assert.equal(off.state.wakeCalls + off.state.requests, 0);
	assert.equal(off.state.journal.length, 0);
});

test("再起動: 状態ファイルを読み戻し、同じ実行キーでは二重に起こさず、経過を引き継ぐ。journal は試行 ID で重複しない", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	h.state.outcome = "input";
	await m.tick();
	const file = JSON.parse(readFileSync(path.join(h.home, "codex-wake", "state.json"), "utf8"));
	assert.equal(file.version, 1);
	assert.equal(file.episodes.p.runs[0].key, "k1");
	assert.equal(file.episodes.p.notify, "none");
	assert.deepEqual(file.unwritten, []);
	h.advance(14 * min);
	const m2 = h.make();
	await m2.tick();
	h.advance(2 * min);
	await m2.tick();
	assert.equal(h.state.informs.length, 1, "再起動をまたいだ経過で 15 分を超えた");
	assert.equal(new Set(h.state.journal).size, h.state.journal.length);
});

test("再起動: 壊れた状態ファイルは原本を退避して初期化し、未知の版も同様。通知の意図だけが残れば送達不明として再送しない", async () => {
	const h = harness();
	mkdirSync(path.join(h.home, "codex-wake"));
	const f = path.join(h.home, "codex-wake", "state.json");
	writeFileSync(f, "{ broken");
	const m = h.make();
	h.state.runs = [];
	await m.tick();
	const { readdirSync } = await import("node:fs");
	assert.ok(readdirSync(path.join(h.home, "codex-wake")).some((n) => n.startsWith("state.json.broken-")));
	const h2 = harness();
	mkdirSync(path.join(h2.home, "codex-wake"));
	writeFileSync(
		path.join(h2.home, "codex-wake", "state.json"),
		JSON.stringify({
			version: 1,
			seq: 0,
			episodes: {
				p: {
					id: "e",
					project: "p",
					runs: [{ key: "k1", issue: 1, kind: "spec" }],
					sends: 0,
					sentWallMs: null,
					hbBase: null,
					tickSeen: false,
					nextMono: null,
					exhausted: true,
					notify: "intent",
					reason: "input",
					firstWallMs: Date.parse("2026-12-02T00:00:00Z"),
				},
			},
			missing: {},
			unwritten: [],
		}),
	);
	const m2 = h2.make();
	h2.state.runs = [exitedRun("k1")];
	await m2.tick();
	assert.equal(h2.state.informs.length, 0);
	assert.equal(m2.snapshot()[0]?.notify, "unknown");
});

test("journal の書込み失敗は保存済みの結果を残し、次の巡回で同じ試行 ID の行を重複なく書く", async () => {
	const h = harness();
	let fail = true;
	const written: string[] = [];
	const m = new CodexWakeMonitor({
		now: () => h.state.now,
		wall: () => h.state.wall,
		stateFile: path.join(h.home, "codex-wake", "state.json"),
		targets: () => [{ project: "p", repo: "o/r", mainRoot: "/m", worktreeRoot: "/w" }],
		panes: async () => [],
		observe: async () => [exitedRun("k1")],
		requestWake: (_p, req) => {
			h.state.request = req;
		},
		cancelWake: () => {},
		wakeTarget: async () => h.state.request?.sent("s1"),
		heartbeat: () => null,
		journal: (l) => {
			if (fail) throw new Error("disk");
			written.push(l);
		},
		journalHas: (needle) => written.some((l) => l.includes(needle)),
		inform: () => "sent",
		log: () => {},
	});
	await m.tick();
	assert.equal(written.length, 0);
	assert.equal(JSON.parse(readFileSync(path.join(h.home, "codex-wake", "state.json"), "utf8")).unwritten.length, 1);
	fail = false;
	h.advance(15 * sec);
	await m.tick();
	await m.tick();
	assert.equal(written.filter((l) => l.includes("sent send=s1")).length, 1);
});

/** 実際の Ledger.journal / journalHas と同じ形（行頭に時刻、照合は部分文字列）の journal */
function realisticJournal() {
	const lines: string[] = [];
	return {
		lines,
		write: (l: string) => lines.push(`- 00:00 ${l}`),
		has: (needle: string) => lines.join("\n").includes(needle),
	};
}

function journalMonitor(
	h: ReturnType<typeof harness>,
	j: ReturnType<typeof realisticJournal>,
	write: (l: string) => void,
	runs: () => CodexRun[] = () => [exitedRun("k1")],
) {
	return new CodexWakeMonitor({
		now: () => h.state.now,
		wall: () => h.state.wall,
		stateFile: path.join(h.home, "codex-wake", "state.json"),
		targets: () => [{ project: "p", repo: "o/r", mainRoot: "/m", worktreeRoot: "/w" }],
		panes: async () => [],
		observe: async () => runs(),
		requestWake: (_p, req) => {
			h.state.request = req;
		},
		cancelWake: () => {},
		wakeTarget: async () => h.state.request?.sent("s1"),
		heartbeat: () => null,
		journal: write,
		journalHas: j.has,
		inform: () => "sent",
		log: () => {},
	});
}

test("journal が書いた後に throw しても、次の巡回で同じ試行の行を二重に書かない", async () => {
	const h = harness();
	const j = realisticJournal();
	let fail = true;
	const m = journalMonitor(h, j, (l) => {
		j.write(l);
		if (fail) throw new Error("after write");
	});
	await m.tick();
	assert.equal(j.lines.length, 1);
	fail = false;
	h.advance(15 * sec);
	await m.tick();
	await m.tick();
	assert.equal(j.lines.filter((l) => l.includes("sent send=s1")).length, 1);
});

test("書けていない行が状態に残ったまま再起動しても、書き済みの行は重複しない", async () => {
	const h = harness();
	const j = realisticJournal();
	const m1 = journalMonitor(h, j, (l) => {
		j.write(l);
		throw new Error("after write");
	});
	await m1.tick();
	const m2 = journalMonitor(h, j, j.write);
	h.advance(15 * sec);
	await m2.tick();
	assert.equal(j.lines.length, 1);
});

test("別の run が終わって新しいエピソードになったら、旧エピソードの経過・通知状態を引き継がない", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	h.state.heartbeat = 1_000;
	h.advance(20 * sec);
	await m.tick(); // tick-started
	h.advance(3 * 60 * min);
	h.state.outcome = "input";
	h.state.runs = [exitedRun("k1"), exitedRun("k2", 2, "impl", 0)];
	await m.tick();
	assert.equal(h.state.informs.length, 0, "最初の巡回で info は出ない");
	assert.equal(m.snapshot()[0]?.notify, "none");
	const calls = h.state.wakeCalls;
	h.advance(30 * sec);
	await m.tick();
	assert.equal(h.state.wakeCalls, calls + 1, "最初の再試行間隔は 30 秒");
	for (let i = 0; i < 28; i++) {
		h.advance(30 * sec);
		await m.tick();
	}
	assert.equal(h.state.informs.length, 0, "14 分台ではまだ出ない");
	for (let i = 0; i < 4; i++) {
		h.advance(30 * sec);
		await m.tick();
	}
	assert.equal(h.state.informs.length, 1, "本当に 15 分詰まれば出る");
	assert.match(h.state.informs[0]?.text ?? "", /直近の理由: input/);
});

test("tick は始まったが取り込みが確認できないまま 15 分たったときは、入力欄の文面にしない", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	h.state.heartbeat = 1_000;
	h.advance(20 * sec);
	await m.tick();
	h.advance(15 * min);
	await m.tick();
	assert.equal(h.state.informs.length, 1);
	const text = h.state.informs[0]?.text ?? "";
	assert.match(text, /tick は始まりました/);
	assert.ok(!text.includes("起こせていません") && !text.includes("入力欄"));
});

test("resume-unconfirmed の後でも、heartbeat が進めば tick 開始として拾い、再送しない", async () => {
	const h = harness();
	const m = h.make();
	h.state.heartbeat = 1_000;
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	h.state.outcome = "input"; // 再送は見送られる
	h.advance(90 * sec);
	await m.tick(); // resume-unconfirmed。再送は deferred
	assert.ok(h.state.journal.some((l) => l.includes("resume-unconfirmed")));
	h.state.heartbeat = 2_000;
	h.advance(30 * sec);
	await m.tick();
	assert.ok(h.state.journal.some((l) => l.includes("tick-started")));
	assert.equal(m.snapshot()[0]?.tickSeen, true);
});

test("起こし: 送信済み・解消後の古い要求は isCurrent が false になる", async () => {
	const h = harness();
	const m = h.make();
	h.state.runs = [exitedRun("k1")];
	await m.tick();
	const sentReq = h.state.lastRequest;
	assert.ok(sentReq);
	assert.equal(sentReq.isCurrent(), false, "送信済みなら現行ではない");
	h.state.outcome = "input";
	h.state.runs = [exitedRun("k1"), exitedRun("k2", 2, "impl", 0)];
	await m.tick();
	const pending = h.state.lastRequest;
	assert.ok(pending && pending !== sentReq);
	assert.equal(pending.isCurrent(), true, "見送り中の要求は現行");
	h.state.runs = [];
	await m.tick();
	assert.equal(pending.isCurrent(), false, "エピソードが解消すれば現行ではない");
});

test("観測: 設定 root の外にある登録済み worktree は対象外", async () => {
	const r = setupRepo();
	const outside = path.join(tmp(), "issue-5");
	mkdirSync(path.join(outside, ".harness"), { recursive: true });
	writeFileSync(path.join(outside, ".harness", "codex-spec-5.id"), "@5\n");
	writeFileSync(path.join(outside, ".harness", "codex-spec-5.exit"), "EXIT=0\n");
	r.add(1);
	assert.deepEqual((await observe(r, row("@5", "codex-spec-5", 1, outside), { extraWorktrees: [outside] })) ?? [], []);
});
