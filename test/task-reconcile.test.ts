import "./isolate.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isAttentionAnswerOk } from "../src/attention-read.ts";
import { loadConfig } from "../src/config.ts";
import { dashboardKey, readDashboard } from "../src/dashboard.ts";
import { Engine } from "../src/engine.ts";
import type { Task } from "../src/ledger.ts";
import { hasHumanWait } from "../src/phase-wait.ts";
import type { Run } from "../src/projects.ts";
import { scheduleReconcile } from "../src/task-reconcile.ts";
import { readFacts } from "../src/task-reconcile-github.ts";
import { classifyWork } from "../src/work-wake.ts";

const cli = { role: "cli", name: "" } as const;
const worker = { role: "worker", name: "p" } as const;
const project = { name: "p", repo: "example/repo", active: true, mode: "native", path: "/fixture" };
const base = { project: "p", issue: "9", pr: "12" };
const next = "タグ作成と公開";
const iso = "2025-01-02T00:00:00Z";
const merged = { state: "MERGED", merged: true, mergedAt: iso, title: "PRの題" };
const release = { publishedAt: iso, isDraft: false, isPrerelease: false };
function fixture() {
	const home = mkdtempSync(path.join(os.tmpdir(), "tr-"));
	const file = (name: string) => path.join(home, name);
	const read = (name: string) => readFileSync(file(name), "utf8");
	const json = (name: string, obj: unknown) => writeFileSync(file(name), JSON.stringify(obj));
	json("config.json", {
		channelIds: ["1"],
		allowedUserIds: ["2"],
		board: { enabled: false },
		socketPath: file("engine.sock"),
	});
	json("projects.json", [project]);
	const posts: string[] = [],
		marks: string[] = [],
		logs: string[] = [],
		calls: string[][] = [];
	const remote = {
		issue: { state: "CLOSED", title: "題 🎁" },
		pr: { ...merged } as Record<string, unknown>,
		tag: null as Record<string, unknown> | null,
		repo: project.repo,
		failure: false,
		sendFail: false,
		before: undefined as undefined | (() => Promise<void>),
	};
	const exec: Run = async (cmd, args, opts) => {
		assert.equal(cmd, "gh");
		assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
		assert.ok(opts?.signal);
		assert.equal(opts.waitForClose, true);
		assert.equal(opts.maxBuffer, 2097152);
		assert.ok(opts.timeoutMs && opts.timeoutMs <= 10000);
		calls.push(args);
		const query = args.find((a) => a.startsWith("query=")) ?? "";
		assert.match(query, /query TaskReconcile/);
		assert.doesNotMatch(query, /mutation|example|secret/);
		const repository: Record<string, unknown> = { nameWithOwner: remote.repo };
		for (const [, alias, kind, n] of query.matchAll(/(\w+):\s*(issue|pullRequest)\(number:\s*(\d+)\)/g)) {
			repository[String(alias)] = { number: Number(n), ...(kind === "issue" ? remote.issue : remote.pr) };
		}
		for (const [, alias, key] of query.matchAll(/(\w+):\s*release\(tagName:\s*\$(\w+)\)/g)) {
			const tagName = args.find((a) => a.startsWith(`${key}=`))?.slice(String(key).length + 1);
			repository[String(alias)] = remote.tag && { tagName, ...remote.tag };
		}
		await remote.before?.();
		return { ok: !remote.failure, stdout: JSON.stringify({ data: { repository } }), stderr: "secret forbidden" };
	};
	const start = () =>
		new Engine({
			config: loadConfig(home),
			exec,
			log: (m) => logs.push(m),
			gatewayFactory: () => ({ start() {}, stop() {}, connected: true, user: null }),
			rest: {
				channel: (id) => Promise.resolve({ id, type: 0 }),
				editMessage: () => Promise.resolve(),
				pin: () => Promise.resolve(),
				sendMessage: (_id, m) => {
					if (remote.sendFail && m.content.includes("マージ完了")) return Promise.reject(new Error("REST 429"));
					posts.push(m.content);
					return Promise.resolve({ id: String(posts.length) });
				},
				react: (_id, _msg, emoji) => {
					marks.push(emoji);
					return Promise.resolve();
				},
			},
		});
	const e = start(),
		l = e.ledger;
	const report = (args: Record<string, string>) => e.call(worker, "report", args) as Promise<Task>;
	const notify = (event: string, extra: Record<string, string> = {}) =>
		e.call(cli, "notify", { ...base, event, ...extra });
	const done = (pr = "12", engine = e) => engine.call(cli, "notify", { ...base, pr, event: "phase", phase: "done" });
	const pending = async () => {
		const t = await report({ issue: "9", pr: "12", title: "公開", postMerge: "pending", next, status: "ai-working" });
		await notify("merge-request");
		await notify("phase", { phase: "awaiting-merge" });
		assert.ok(hasHumanWait(l, "p"));
		assert.match(l.renderBoard(), /A-1/);
		assert.equal(readDashboard(l, dashboardKey(l)).attention[0]?.id, "A-1");
		l.drain("concierge");
		return t.id;
	};
	const notices = () => l.drain("concierge").filter((i) => i.meta.kind === "task-reconcile");
	return {
		e,
		l,
		home,
		start,
		read,
		file,
		json,
		remote,
		posts,
		marks,
		calls,
		logs,
		report,
		notify,
		done,
		pending,
		notices,
	};
}

test("T1 登録前の検証、他 project・循環・曖昧な Issue を拒否", async () => {
	const { e, l, report } = fixture();
	for (const args of [
		{ postMerge: "confirmed" },
		{ postMerge: "pending", next: " " },
		{ releaseTag: "\n" },
		{ postMerge: "yes" },
		{ releaseTag: "x".repeat(300) },
	]) {
		await assert.rejects(e.call(worker, "report", { issue: "1", ...args }));
		await assert.rejects(e.call(cli, "task_create", { project: "p", title: "x", ...args }));
	}
	assert.equal(l.state().taskSeq, 0);
	const a = l.createTask({ project: "p", issue: "9", title: "a" }),
		b = l.createTask({ project: "p", issue: "9", title: "b" });
	const c = l.createTask({ project: "q", title: "c" });
	await assert.rejects(report({ task_id: c.id, status: "done" }));
	await assert.rejects(report({ task_id: a.id, issue: "8" }));
	await assert.rejects(report({ issue: "9", status: "done" }), /T-0001.*T-0002/);
	for (const handoffTo of [a.id, c.id, "T-4040"])
		await assert.rejects(e.call(cli, "task_update", { id: a.id, handoffTo }));
	await e.call(cli, "task_update", { id: a.id, handoffTo: b.id });
	await assert.rejects(e.call(cli, "task_update", { id: b.id, handoffTo: a.id }));
	assert.equal(l.task(a.id)?.handoffTo, b.id);
});

for (const pr of ["12", ""]) {
	test(`T2/T3 Discord 回答なし、PR「${pr}」、毎時は通知のみ、再送・再起動後も印とマージ完了の投稿は1回`, async () => {
		const { e, l, home, pending, read, report, done, notify, posts, marks, start, remote, notices } = fixture();
		const id = await pending();
		const before = l.task(id);
		for (const patch of [
			{ status: "done" },
			{ next: " " },
			{ postMerge: "confirmed", status: "done" },
			{ postMerge: "confirmed", note: "公開" },
		]) {
			await assert.rejects(e.call(worker, "report", { task_id: id, ...patch }));
			await assert.rejects(e.call(cli, "task_update", { id, ...patch }));
		}
		await assert.rejects(report({ task_id: id, pr: "99" }));
		await done("13");
		for (const data of [
			{ state: "OPEN", merged: false, mergedAt: null },
			{ state: "CLOSED", merged: false, mergedAt: null },
			{ ...merged, mergedAt: null },
			{ ...merged, number: 23 },
		]) {
			remote.pr = data;
			await done(pr);
		}
		remote.pr = merged;
		remote.failure = true;
		await done(pr);
		remote.failure = false;
		remote.repo = "another/repo";
		await done(pr);
		remote.repo = project.repo;
		assert.deepEqual(l.task(id), before);
		assert.equal(l.openAttention().length, 1);
		assert.equal(posts.length, 1);
		assert.deepEqual(marks, []);
		await e.reconcileTasks();
		await start().reconcileTasks();
		assert.equal(notices().length, 1);
		assert.equal(l.openAttention().length, 1);
		await done(pr);
		const saved = read(`tasks/${id}.md`),
			closed = l.attention()[0];
		assert.ok(closed?.resolvedAt && Number.isFinite(Date.parse(closed.resolvedAt)));
		assert.equal(closed.answer, "（PR merged）");
		assert.equal(closed.handedAt, undefined);
		assert.equal(isAttentionAnswerOk(closed.answer, [], closed.id), false);
		await done(pr);
		await done("12", start());
		await notify("phase", { phase: "awaiting-merge" });
		assert.equal(read(`tasks/${id}.md`), saved);
		assert.deepEqual(l.attention(), [closed]);
		assert.deepEqual(marks, ["☑️"]);
		assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
		assert.equal(l.state().doneSinceRetro, 0);
		assert.equal(hasHumanWait(l, "p"), false);
		assert.deepEqual(l.drain("p"), []);
		assert.ok(
			!classifyWork("p", { issues: [], prs: [], failures: [] }, l.wakeLocal("p"), Date.now()).reasons.includes(
				"answer",
			),
		);
		const t = l.task(id);
		assert.ok(t);
		assert.deepEqual(
			[t.status, t.phase, t.waiting, t.next, t.postMerge, t.pr],
			["ai-working", "", "", next, "pending", "12"],
		);
		const dash = readDashboard(l, dashboardKey(l));
		assert.equal(dash.health, "ok");
		assert.deepEqual(dash.attention, []);
		assert.equal(dash.working[0]?.kind, "ai-working");
		for (const name of ["board.md", "attention.md"]) {
			assert.match(read(name), /あなた待ち/);
			assert.doesNotMatch(read(name), /A-1/);
		}
		assert.deepEqual(await e.call(cli, "attention_list", {}), []);
		assert.deepEqual(await e.call(cli, "attention_list", { includeResolved: true }), [closed]);
		const attention = (...args: string[]) =>
			JSON.parse(
				execFileSync("bin/dle", ["attention", ...args, "--json"], {
					encoding: "utf8",
					env: { ...process.env, DLE_HOME: home, DLE_SOCKET: path.join(home, "engine.sock") },
				}),
			);
		assert.deepEqual(attention(), []);
		assert.deepEqual(attention("--all").items, [closed]);
		await report({ task_id: id, status: "blocked", note: "反映失敗" });
		await done();
		await e.reconcileTasks();
		assert.equal(l.task(id)?.status, "blocked");
		await report({ task_id: id, status: "ai-working" });
		const confirmed = { task_id: id, postMerge: "confirmed", status: "done", note: "配布先の版を確認" };
		await report(confirmed);
		const final = read(`tasks/${id}.md`);
		await report(confirmed);
		await done();
		assert.equal(read(`tasks/${id}.md`), final);
		assert.equal(l.tasks().length, 1);
		assert.equal(l.task(id)?.next, "");
		assert.equal(l.task(id)?.status, "done");
		assert.equal(l.state().doneSinceRetro, 1);
		assert.deepEqual(l.attention(), [closed]);
		assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
	});
}

test("T3 一覧の保存中断と復旧、待ちだけの残存、再送でもマージ完了の投稿は1回", async () => {
	const { l, pending, file, done, start, posts, read, marks } = fixture();
	const id = await pending();
	const raw = read(`tasks/${id}.md`);
	renameSync(file("attention.md"), file("before"));
	mkdirSync(file("attention.md"));
	await assert.rejects(done());
	assert.equal(l.task(id)?.status, "waiting-human");
	rmSync(file("attention.md"), { recursive: true });
	renameSync(file("before"), file("attention.md"));
	await done("12", start());
	assert.doesNotMatch(read("attention.md"), /A-1/);
	writeFileSync(file(`tasks/${id}.md`), raw);
	await done("12", start());
	await done();
	assert.equal(hasHumanWait(l, "p"), false);
	assert.ok(marks.length <= 1);
	assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
});

test("T3 別の待ちを保持し、外部読取中の置換・回答を上書きしない", async () => {
	for (const mode of ["別待ち", "再依頼", "回答"]) {
		const { e, l, pending, notify, done, remote, marks } = fixture();
		const id = await pending();
		if (mode === "別待ち") await notify("blocked");
		else
			remote.before = async () => {
				if (mode === "再依頼") await notify("merge-request");
				else await e.call(cli, "attention_answer", { id: "A-1", answer: "OK" });
			};
		const other = l.openAttention()[1];
		await done();
		if (mode === "回答") {
			assert.deepEqual(marks, ["✅"]);
			assert.ok(l.attention()[0]?.handedAt);
			continue;
		}
		assert.deepEqual(
			l.openAttention().map((a) => a.id),
			["A-2"],
		);
		if (other) assert.deepEqual(l.openAttention(), [other]);
		assert.match(l.task(id)?.waiting ?? "", /^A-2 /);
		assert.ok(hasHumanWait(l, "p"));
	}
});

test("T3 配送で blocked を解除、遅着・新しい停止・システム解決を区別", async () => {
	const { e, l, notify, report, read, file } = fixture();
	await notify("blocked");
	await notify("phase", { phase: "blocked" });
	const raw = read("tasks/T-0001.md");
	await e.call(cli, "attention_answer", { id: "A-1", answer: "再開" });
	await notify("phase", { phase: "blocked" });
	assert.ok(l.attention()[0]?.handedAt);
	assert.equal(hasHumanWait(l, "p"), false);
	writeFileSync(file("tasks/T-0001.md"), raw);
	await e.reconcileTasks();
	assert.equal(hasHumanWait(l, "p"), false);
	await report({ task_id: "T-0001", status: "blocked" });
	await e.reconcileTasks();
	assert.equal(l.task("T-0001")?.status, "blocked");
	await notify("blocked");
	l.resolveAttention("A-2", "（完了）");
	await e.reconcileTasks();
	assert.ok(hasHumanWait(l, "p"));
});

test("T4 20件ずつ照会し、旧ヘッダ・複数行履歴・手入力を保ち、変数でタグを渡す", async () => {
	const { e, l, remote, calls, file, read } = fixture();
	for (let n = 1; n <= 20; n++)
		l.createTask({ project: "p", issue: String(n), title: n === 1 ? "（件名は未取得）" : " " });
	const t = l.createTask({ project: "p", title: "仮（件名は未取得）" });
	l.updateTask(t.id, { issue: "1", releaseTag: "v1/secret" });
	const name = "tasks/T-0001.md";
	writeFileSync(file(name), `${read(name).replace("id:", "extra: 保持\nid:")}継続行\n`);
	await e.reconcileTasks();
	assert.equal(calls.length, 2);
	assert.ok(calls.flat().some((a) => a.endsWith("=v1/secret")));
	assert.equal(l.tasks().filter((x) => x.title === "題 🎁").length, 20);
	assert.match(read(name), /extra: 保持/);
	assert.match(read(name), /\n継続行\n/);
	assert.equal(l.task(t.id)?.title, t.title);
	const raw = read(name);
	await e.reconcileTasks();
	assert.equal(read(name), raw);
	remote.issue.title = "危険\nstatus: done";
	l.updateTask(t.id, { title: "" });
	await e.reconcileTasks();
	assert.equal(l.task(t.id)?.title, "");
});

test("T5 停止開始より後の実マージだけが解除、件名と同時補完、再停止は維持", async () => {
	for (const [at, expected] of [
		["2024-01-01T00:00:00Z", true],
		[iso, false],
		["2025-02-01T00:00:00Z", false],
	] as const) {
		const { e, l } = fixture();
		const t = l.createTask({ project: "p", title: "", issue: "9", next: "保持" });
		l.updateTask(t.id, { status: "blocked", phase: "blocked", blockedAt: at, blockedBy: "pr:12", pr: "12" });
		await e.reconcileTasks();
		const after = l.task(t.id);
		assert.ok(after);
		assert.equal(after.title, "題 🎁");
		assert.equal(after.next, "保持");
		assert.equal(after.status, expected ? "ai-working" : "blocked");
		assert.equal(after.phase, expected ? "" : "blocked");
	}
});

test("T5 巡回の共有、読取中の変更、停止と以後の実行", async () => {
	const { e, l, remote, calls } = fixture();
	const t = l.createTask({ project: "p", title: "", issue: "9" });
	let finish = () => {};
	remote.before = () =>
		new Promise<void>((r) => {
			finish = r;
		});
	const first = e.reconcileTasks();
	assert.equal(first, e.reconcileTasks());
	l.updateTask(t.id, { title: "手入力" });
	finish();
	await first;
	assert.equal(l.task(t.id)?.title, "手入力");
	const second = e.reconcileTasks();
	const stop = e.stop();
	finish();
	await Promise.all([stop, second]);
	await e.reconcileTasks();
	assert.equal(calls.length, 2);
});

test("T5/T6 原因ごとの一回性、再起動・欠測・解消・再発、破損・claimed の保持", async () => {
	const { l, e, remote, start, file, read, notices, posts } = fixture();
	const t = l.createTask({ project: "p", issue: "9", status: "done", title: "secret" });
	l.updateTask(t.id, { pr: "12", releaseTag: "v1" });
	remote.issue.state = "OPEN";
	remote.pr = { ...merged, state: "OPEN", merged: false, mergedAt: null };
	await e.reconcileTasks();
	const initial = notices();
	assert.equal(initial.length, 3);
	assert.equal(new Set(initial.map((x) => x.meta.reason)).size, 3);
	assert.doesNotMatch(JSON.stringify(initial), /secret/);
	assert.equal(posts.length, 0);
	const state = "task-reconcile.json";
	assert.equal(statSync(file(state)).mode & 0o777, 0o600);
	const text = read(state);
	assert.doesNotMatch(text, /secret/);
	const claimed = text.replaceAll("accepted", "claimed");
	writeFileSync(file(state), claimed);
	remote.failure = true;
	await start().reconcileTasks();
	remote.failure = false;
	await start().reconcileTasks();
	assert.deepEqual(notices(), []);
	writeFileSync(file(state), text);
	remote.issue.state = "CLOSED";
	remote.pr = merged;
	remote.tag = { ...release, isDraft: true };
	await e.reconcileTasks();
	remote.tag = release;
	await e.reconcileTasks();
	assert.equal(JSON.parse(read(state)).active.length, 0);
	remote.issue.state = "OPEN";
	await e.reconcileTasks();
	assert.equal(notices().length, 1);
	const broken = '{"version":1,"version":1,"active":[]}';
	writeFileSync(file(state), broken);
	remote.tag = null;
	await e.reconcileTasks();
	assert.equal(read(state), broken);
	assert.deepEqual(notices(), []);
	assert.equal(l.task(t.id)?.status, "done");
});

test("T6 同一 Issue と番号なし引継ぎは各1件、別 Issue の同名・単なる言及は除く", async () => {
	const { e, l, remote, notices } = fixture();
	remote.issue.state = "OPEN";
	for (const issue of ["9", "9", "9", "10"]) l.createTask({ project: "p", issue, title: "同名" });
	const old = l.createTask({ project: "p", title: "旧", next: "引継ぎ先 T-0006" });
	l.createTask({ project: "p", title: "新", issue: "11" });
	l.createTask({ project: "p", title: "ほか", next: "T-00060 を参照" });
	await e.reconcileTasks();
	const events = notices();
	assert.equal(events.length, 2);
	assert.deepEqual(events.map((x) => x.meta.task_ids).sort(), ["T-0001,T-0002,T-0003", "T-0005,T-0006"]);
	assert.equal(l.task(old.id)?.status, "inbox");
	assert.equal(l.tasks().length, 7);
	await e.reconcileTasks();
	assert.equal(notices().length, 0);
});

test("T1/T5 不正な見出し・重複キー・symlink は書き換えない", async () => {
	for (const kind of ["heading", "key", "link"]) {
		const { e, l, file, read } = fixture();
		l.createTask({ project: "p", title: "", issue: "9" });
		const name = "tasks/T-0001.md";
		if (kind === "link") {
			renameSync(file(name), file("other"));
			symlinkSync(file("other"), file(name));
		} else
			writeFileSync(
				file(name),
				read(name)
					.replace("## 経緯", kind === "heading" ? "壊れた見出し" : "## 経緯")
					.replace("id:", kind === "key" ? "id: T-0001\nid:" : "id:"),
			);
		const before = read(name);
		await e.reconcileTasks();
		assert.ok(existsSync(file(name)));
		assert.equal(read(name), before);
	}
});

test("T2 通常のマージ待ちは実マージで完了し、再報告で加算・投稿を繰り返さない", async () => {
	const { notify, l, done, remote, posts } = fixture();
	await notify("merge-request");
	await notify("phase", { phase: "awaiting-merge" });
	remote.pr = { ...merged, state: "OPEN", merged: false, mergedAt: null };
	await done();
	assert.equal(l.openAttention().length, 1);
	remote.pr = merged;
	await done();
	assert.equal(l.tasks()[0]?.status, "done");
	await done();
	assert.equal(l.tasks().length, 1);
	assert.equal(l.tasks()[0]?.status, "done");
	assert.equal(l.state().doneSinceRetro, 1);
	assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
});

test("T2/T3 同じ PR の他タスク・他 project・Issue なしや別種別の依頼を変更しない", async () => {
	const { pending, done, l } = fixture();
	const taskId = await pending();
	const other = { ...base, taskId, title: "別", summary: "", url: "", kind: "merge" as const };
	for (const ref of [
		{ taskId: "T-0099" },
		{ project: "q", taskId: "T-0098" },
		{ taskId: "", issue: "" },
		{ kind: "interview" as const },
	]) {
		l.addAttention({ ...other, ...ref });
	}
	const before = l.openAttention().slice(1);
	await done();
	assert.deepEqual(l.openAttention(), before);
	assert.equal(hasHumanWait(l, "p"), true);
	const f = fixture();
	const id = await f.pending();
	const different = f.l.addAttention({ ...other, taskId: id, pr: "13" }).attention;
	await f.done();
	assert.deepEqual(f.l.openAttention(), [different]);
});

test("T3 実回答後の確認・再報告と保留配送では回答の時刻と印を上書きしない", async () => {
	for (const answer of ["OK", "NG: 修正"]) {
		const { e, pending, done, notify, l, marks, posts } = fixture();
		const id = await pending();
		e.onRefresh("p", "start");
		const res = await e.call(cli, "attention_answer", { id: "A-1", answer });
		assert.deepEqual(res, { attention: "A-1", delivery: "held" });
		const before = l.attention();
		assert.ok(before[0]?.handedAt);
		await notify("phase", { phase: "awaiting-merge" });
		assert.equal(hasHumanWait(l, "p"), false);
		await done();
		await done();
		assert.deepEqual(l.attention(), before);
		assert.equal(l.task(id)?.next, next);
		assert.equal(l.task(id)?.status, "ai-working");
		assert.deepEqual(marks, ["✅"]);
		assert.equal(l.drain("p").length, 1);
		assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
	}
});

test("T4/T5 PRのみの件名、pending の正式 Release と欠測・draft・別版・prerelease", async () => {
	const { e, l, remote, notices } = fixture();
	const t = l.createTask({ project: "p", title: "", postMerge: "pending", next, releaseTag: "v2" });
	l.updateTask(t.id, { pr: "12", status: "ai-working" });
	for (const tag of [
		null,
		{ ...release, isDraft: true },
		{ ...release, isPrerelease: true },
		{ ...release, tagName: "V2" },
		{ ...release, publishedAt: null },
	]) {
		remote.tag = tag;
		await e.reconcileTasks();
		assert.ok(notices().every((m) => m.meta.disposition === "repaired"));
	}
	assert.equal(l.task(t.id)?.title, "PRの題");
	remote.tag = release;
	await e.reconcileTasks();
	assert.equal(notices()[0]?.meta.reason, "release-found");
	assert.equal(l.task(t.id)?.status, "ai-working");
});

test("T5 登録の差替えや即時処理との競合で古い巡回結果を使わない", async () => {
	const { e, l, remote, pending, done, notices, json } = fixture();
	await pending();
	let release = () => {};
	remote.before = () =>
		new Promise<void>((r) => {
			release = r;
		});
	const first = e.reconcileTasks();
	remote.before = undefined;
	await done();
	release();
	await first;
	assert.deepEqual(notices(), []);
	const t = l.createTask({ project: "p", issue: "10", title: "" });
	remote.before = () =>
		new Promise<void>((r) => {
			release = r;
		});
	const second = e.reconcileTasks();
	json("projects.json", [{ ...project, repo: "other/repo" }]);
	release();
	await second;
	assert.equal(l.task(t.id)?.title, "");
	assert.deepEqual(notices(), []);
});

test("T6 書込み失敗で未送信、配送結果不明なら再起動でも二重投入しない", async () => {
	const { e, l, file, notices, start } = fixture();
	l.createTask({ project: "p", issue: "9", title: "題" });
	mkdirSync(file("task-reconcile.json"));
	await e.reconcileTasks();
	assert.deepEqual(notices(), []);
	rmSync(file("task-reconcile.json"), { recursive: true });
	const save = l.saveNotices.bind(l);
	l.saveNotices = (rows) => {
		if (rows.some((row) => row.stage === "accepted")) throw Error("中断");
		save(rows);
	};
	await e.reconcileTasks();
	assert.equal(notices().length, 1);
	assert.equal(l.readNotices()[0]?.stage, "claimed");
	await start().reconcileTasks();
	assert.equal(notices().length, 0);
});

test("T5 起動直後と毎時だけ巡回する", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let runs = 0;
	const timer = scheduleReconcile(() => {
		runs++;
	});
	assert.equal(runs, 1);
	t.mock.timers.tick(3599999);
	assert.equal(runs, 1);
	t.mock.timers.tick(1);
	assert.equal(runs, 2);
	t.mock.timers.tick(3600000);
	assert.equal(runs, 3);
	clearInterval(timer);
	t.mock.timers.tick(3600000);
	assert.equal(runs, 3);
});

test("T4 GraphQL の部分エラーは分割し、成功した参照だけを採用する", async () => {
	const input = new Map([
		[
			project.repo,
			[
				{ issue: "9", pr: "12" },
				{ issue: "9", pr: "0" },
			],
		],
	]);
	const calls: string[] = [];
	const run: Run = (_cmd, args) => {
		const query = args.find((s) => s.startsWith("query=")) ?? "";
		calls.push(query);
		const body = {
			data: { repository: { nameWithOwner: "Example/Repo", i0: { number: 9, state: "OPEN", title: "正常" } } },
		};
		return Promise.resolve({
			ok: true,
			stderr: "",
			stdout: JSON.stringify(query.includes("pullRequest") ? { ...body, errors: [{ type: "NOT_FOUND" }] } : body),
		});
	};
	const result = await readFacts(input, run, new AbortController().signal, () => {});
	assert.equal(calls.length, 3);
	assert.equal(result.data.get(project.repo)?.issue.get("9")?.title, "正常");
	assert.equal(result.data.get(project.repo)?.pr.size, 0);
});

test("T2/T3 確認後の後着した待ち・後工程の再報告で別行を作らない", async () => {
	const { pending, l, report, done, notify } = fixture();
	const id = await pending();
	await done();
	await report({ task_id: id, status: "done", postMerge: "confirmed", note: "稼働版確認" });
	await notify("phase", { phase: "awaiting-merge" });
	await assert.rejects(report({ issue: "9", pr: "12", status: "blocked" }));
	assert.equal(l.tasks().length, 1);
	assert.equal(l.task(id)?.status, "done");
});

test("T3 先に done にされた task でも最初の phase done でマージ完了を1回投稿し、再送で重複しない", async () => {
	const { e, l, report, done, posts, logs } = fixture();
	const t = await report({ issue: "9", pr: "12", title: "通常", status: "ai-working" });
	await report({ task_id: t.id, status: "done" });
	assert.equal(l.task(t.id)?.status, "done");
	await done();
	assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
	await done();
	assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 1);
	assert.equal(l.tasks().length, 1);
	assert.equal(logs.filter((m) => m.includes("送信結果が不明")).length, 0);
	void e;
});

test("T3 マージ完了の投稿が失敗して claimed が残った再送は、投稿せず診断を残す", async () => {
	const { l, report, done, posts, logs, remote } = fixture();
	const t = await report({ issue: "9", pr: "12", title: "通常", status: "ai-working" });
	remote.sendFail = true;
	await assert.rejects(done());
	remote.sendFail = false;
	assert.equal(l.task(t.id)?.status, "done");
	await done();
	assert.equal(posts.filter((s) => s.includes("マージ完了")).length, 0);
	assert.equal(logs.filter((m) => m.includes("送信結果が不明")).length, 1);
	assert.equal(l.tasks().length, 1);
});
