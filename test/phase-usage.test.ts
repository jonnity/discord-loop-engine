import "./isolate.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseEvent } from "../src/phase-usage-evidence.ts";
import { type Diagnostics, readRows, sources } from "../src/phase-usage-input.ts";

const from = "2026-01-01T00:00:00Z";
const until = "2026-01-01T00:30:00Z";
const at = (second: number) => new Date(Date.parse(from) + second * 1000).toISOString();
const tokens = { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 };
const sessionId = "session-secret";
const cwd = "/private-path-secret/work";
const mainFile = `encoded-path-secret/${sessionId}.jsonl`;
const childFile = (agent: string) => `encoded-path-secret/${sessionId}/subagents/agent-${agent}.jsonl`;
const session = { sessionId, cwd, isSidechain: false };
const user = (second: number, content: unknown, fields = {}) => ({
	type: "user",
	timestamp: at(second),
	...session,
	...fields,
	message: { content },
});
const assistant = (id: string | null, second: number, content: unknown = [], fields = {}, usage: unknown = tokens) => ({
	type: "assistant",
	timestamp: at(second),
	...session,
	...fields,
	message: { id, model: "claude-sonnet-model-secret", usage, content },
});
const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const command = (id: string, value: string) => tool(id, "Bash", { command: value });
const result = (id: string, content: string, is_error = false) => ({
	type: "tool_result",
	tool_use_id: id,
	content,
	is_error,
});
const phase = (id: string, value: string, issue = 111) => command(id, `harness-phase ${issue} ${value}`);
const success = (id: string, value: string, issue = 111) => result(id, `harness-phase: #${issue} → ${value}`);
const patrol = "<command-name>/discord-loop-engine:issue-loop</command-name>";

function fixture(t: { after: (cleanup: () => void) => void }) {
	const home = mkdtempSync(path.join(os.tmpdir(), "usage-fixture-secret-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const root = path.join(home, "projects");
	mkdirSync(root);
	const context = path.join(home, "context-secret.json");
	const writeContext = (value: unknown) => writeFileSync(context, JSON.stringify(value), { mode: 0o600 });
	writeContext({
		schemaVersion: 1,
		projects: [{ project: "app", paths: ["/private-path-secret"], mode: "harness" }],
		sessions: [{ sessionId, project: "app", cwd }],
	});
	const write = (relative: string, rows: unknown[] | Buffer) => {
		const file = path.join(root, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, Array.isArray(rows) ? rows.map((row) => `${JSON.stringify(row)}\n`).join("") : rows);
		return file;
	};
	const args = [
		"usage",
		"--from",
		from,
		"--until",
		until,
		"--claude-home",
		home,
		"--context",
		context,
		"--format",
		"json",
	];
	const run = (flags = args) => spawnSync("bin/dle", flags, { encoding: "utf8", timeout: 30000 });
	return { home, root, context, args, writeContext, write, run };
}

test("成功後の工程・巡回・親子と孫の帰属を同じ採用集合から集計する", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		user(-2, patrol, { turnOrigin: "scheduled" }),
		assistant("transition-secret", 0, [phase("tool-design-secret", "designing")]),
		user(1, [success("tool-design-secret", "designing")]),
		assistant("design-secret", 2, [phase("tool-impl-secret", "implementing")]),
		user(3, [success("tool-impl-secret", "implementing")]),
		assistant("implementation-secret", 4, [phase("tool-review-secret", "impl-review")]),
		user(5, [success("tool-review-secret", "impl-review")]),
		assistant("review-secret", 6, [tool("tool-agent-secret", "Agent", { description: "検証役" })]),
		user(90, [result("tool-agent-secret", "agentId: first-agent-secret\nresult-body-secret")]),
		user(91, "user-body-secret"),
		assistant("unknown-secret", 92),
	]);
	const child = { isSidechain: true, agentId: "first-agent-secret", cwd: "/different-child-path-secret" };
	f.write(childFile("first-agent-secret"), [
		user(7, "agent-prompt-secret", child),
		assistant("sub-secret", 8, [tool("nested-tool-secret", "Agent", { description: "child" })], child),
		user(88, [result("nested-tool-secret", "agentId: nested-agent-secret")], child),
	]);
	f.write(childFile("nested-agent-secret"), [
		assistant("nested-secret", 9, [], { isSidechain: true, agentId: "nested-agent-secret" }),
	]);
	f.write(childFile("orphan-agent-secret"), [
		assistant("orphan-secret", 10, [], { isSidechain: true, agentId: "orphan-agent-secret" }),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const report = JSON.parse(r.stdout);
	assert.equal(report.schemaVersion, 1);
	assert.deepEqual(report.totals, {
		calls: 8,
		usage: { input: 8, cacheCreation: 16, cacheRead: 24, output: 32 },
		weighted: "190.40",
		averageContext: 6,
	});
	assert.equal(report.scopes.dle.totals.calls, 8);
	assert.equal(report.subtotals.actor.main.calls, 5);
	assert.equal(report.subtotals.actor.subagent.calls, 3);
	for (const [key, calls] of Object.entries({ patrol: 1, design: 1, implementation: 1, review: 3, unknown: 2 })) {
		assert.equal(report.subtotals.phase[key].calls, calls);
	}
	assert.equal(
		report.breakdown.find(
			(cell: { project: string; actor: string; phase: string }) =>
				cell.project === "app" && cell.actor === "subagent" && cell.phase === "review",
		).totals.weighted,
		"47.60",
	);
	assert.equal(report.coverage.phase.unknown.calls, 2);
	assert.equal(report.timeBuckets.length, 2);
	assert.equal(report.timeBuckets[0].totals.calls, 8);
	assert.equal(report.timeBuckets[1].totals.averageContext, null);
	assert.equal(report.evidence.patrol.origins.scheduled.calls, 1);
	assert.equal(report.evidence.review.roles.verifier.calls, 2);
	const md = f.run(f.args.slice(0, -2));
	assert.equal(md.status, 0, md.stderr);
	assert.match(md.stdout, /190\.40/);
	assert.match(md.stdout, /\| app \| subagent \| review \| 2 \|/);
	assert.doesNotMatch(r.stdout + r.stderr + md.stdout + md.stderr, /secret|#111/);
});

test("代表時刻を窓の前に選び、積算上限と明示した帰属不明を処理する", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		assistant("outside-first", -1),
		assistant("outside-first", 0),
		assistant("inside-first", 0, [], session, { input_tokens: 1, cache_read_input_tokens: null }),
		assistant("inside-first", 1800, [], session, { input_tokens: 1 }),
		assistant("max-output", 1799, [], session, { input_tokens: 0, output_tokens: Number.MAX_SAFE_INTEGER }),
		assistant("ended", 1800),
	]);
	const r = f.run(f.args.map((arg) => (arg === from ? "2026-01-01T09:00:00+09:00" : arg)));
	assert.equal(r.status, 0, r.stderr);
	const report = JSON.parse(r.stdout);
	assert.equal(report.from, new Date(from).toISOString());
	assert.equal(report.totals.calls, 2);
	assert.equal(report.totals.weighted, "45035996273704956.00");
	assert.equal(report.totals.averageContext, 0.5);
	assert.equal(report.inputStatus.duplicateRows, 2);
	assert.equal(report.inputStatus.outsideWindow, 2);
	assert.equal(report.timeBuckets[1].totals.calls, 1);
	assert.equal(report.coverage.phase.knownShare, 0);
	const empty = f.run(f.args.map((arg) => (arg === from ? at(7200) : arg === until ? at(7260) : arg)));
	assert.equal(empty.status, 0, empty.stderr);
	assert.deepEqual(JSON.parse(empty.stdout).totals, {
		calls: 0,
		usage: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 },
		weighted: "0.00",
		averageContext: null,
	});
});

test("競合・破損・過大行・symlink を理由別に数え、順序によらず全除外する", (t) => {
	const f = fixture(t);
	const competing = [
		assistant("conflict-secret", 0),
		assistant("conflict-secret", 1, [], session, { input_tokens: 12345 }),
		assistant(null, 2),
		assistant("bad-stamp-secret", 3, [], { timestamp: "bad-time-secret" }),
		assistant("bad-usage-secret", 4, [], session, { input_tokens: -1 }),
		assistant("actor-conflict-secret", 5),
		assistant("good", 6),
	];
	f.write(childFile("agent-secret"), [
		assistant("actor-conflict-secret", 5, [], { isSidechain: true, agentId: "agent-secret" }),
	]);
	const malformed = Buffer.concat([
		Buffer.from("{bad-json-secret}\n"),
		Buffer.from([0xff, 10]),
		Buffer.alloc(4 * 1024 * 1024 + 1, 0x20),
		Buffer.from('\n{"tail-secret"'),
	]);
	f.write("nested/other/bad-secret.jsonl", malformed);
	symlinkSync(path.join(f.root, mainFile), path.join(f.root, "link-secret.jsonl"));
	for (const rows of [competing, [...competing].reverse()]) {
		f.write(mainFile, rows);
		const r = f.run();
		assert.equal(r.status, 3, r.stderr);
		assert.doesNotMatch(r.stdout + r.stderr, /secret/);
		const j = JSON.parse(r.stdout);
		assert.equal(j.inputStatus.complete, false);
		assert.equal(j.totals.calls, 1);
		for (const [key, value] of Object.entries({
			conflictIds: 2,
			conflictRows: 4,
			invalidJson: 1,
			invalidUtf8: 1,
			oversizedLines: 1,
			partialTails: 1,
			symlinks: 1,
			missingId: 1,
			invalidTimestamp: 1,
			invalidUsage: 1,
		}))
			assert.equal(j.inputStatus[key], value, key);
	}
});

test("複合 Bash・失敗・工程の競合・compact は誤帰属を増やさない", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		user(0, "harness-phase 111 designing"),
		assistant("one", 1, [command("quoted", "echo 'harness-phase 111 designing'")]),
		user(2, [success("quoted", "designing")]),
		assistant("two", 3, [phase("failed", "designing")]),
		user(4, [result("failed", "harness-phase: #111 → designing", true)]),
		assistant("three", 5, [phase("first", "designing"), phase("second", "implementing", 112)]),
		user(6, [success("first", "designing"), success("second", "implementing", 112)]),
		assistant("four", 7, [phase("single", "designing")]),
		user(8, [success("single", "designing")]),
		assistant("five", 9),
		user(10, "compact-secret", { isCompactSummary: true }),
		assistant("six", 11),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.design.calls, 1);
	assert.equal(j.subtotals.phase.unknown.calls, 5);
});

test("無効な引数・context・入力ルートは固定診断を返し、空入力と区別する", (t) => {
	const f = fixture(t);
	for (const args of [
		[...f.args, "--from", from],
		[...f.args, "--secret", "bad-secret"],
		f.args.map((arg) => (arg === from ? "2026-01-01" : arg)),
		f.args.map((arg) => (arg === from ? "2026-02-30T00:00:00Z" : arg)),
		f.args.map((arg) => (arg === until ? "2999-01-01T00:00:00Z" : arg)),
		f.args.map((arg) => (arg === until ? from : arg)),
	]) {
		const r = f.run(args);
		assert.equal(r.status, 2, r.stderr);
		assert.equal(r.stdout, "");
		assert.doesNotMatch(r.stderr, /secret/);
	}
	assert.equal(f.run().status, 3);
	const source = f.write(mainFile, [assistant("first", 1)]);
	const before = readFileSync(source);
	f.writeContext({
		schemaVersion: 1,
		projects: [{ project: "bad-secret<script>", paths: ["/x"], mode: "harness" }],
		sessions: [],
	});
	assert.equal(f.run().status, 2);
	assert.deepEqual(readFileSync(source), before);
	assert.equal(
		f.run(f.args.slice(0, 7).map((arg) => (arg === f.home ? path.join(f.home, "missing-secret") : arg))).status,
		1,
	);
});

test("bin/dle のパイプ出力は独立に3回一致し、出力先が閉じれば失敗する", async (t) => {
	const f = fixture(t);
	const file = f.write(mainFile, [assistant("first", 0)]);
	const before = readFileSync(file);
	const reports = [];
	for (let trial = 0; trial < 3; trial++) {
		const r = spawnSync("bash", ["-o", "pipefail", "-c", 'bin/dle "$@" | cat', "usage", ...f.args], {
			encoding: "utf8",
			timeout: 30000,
		});
		assert.equal(r.status, 0, r.stderr);
		reports.push(r.stdout);
	}
	assert.equal(new Set(reports).size, 1);
	const child = spawn("bin/dle", f.args, { stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.destroy();
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	const exit = await new Promise((resolve) => child.on("close", resolve));
	assert.equal(exit, 1, stderr);
	assert.doesNotMatch(stderr, /secret|EPIPE/);
	assert.deepEqual(readFileSync(file), before);
});

test("同じ応答の分割結果を待ち、並行 Issue をひとつの工程へ帰属させない", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		user(0, patrol),
		assistant("parallel", 1, [phase("design", "designing")]),
		assistant("parallel", 2, [phase("review", "impl-review", 112)]),
		user(3, [success("design", "designing")]),
		assistant("waiting", 4),
		user(5, [success("review", "impl-review", 112)]),
		assistant("mixed", 6),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.patrol.calls, 1);
	assert.equal(j.subtotals.phase.unknown.calls, 2);
	assert.equal(j.subtotals.phase.design.calls, 0);
	assert.equal(j.evidence.markers.conflictingTransitions, 1);
});

test("最長の登録範囲と確認済み session を照合し、窓口・native・対象外を区別する", (t) => {
	const f = fixture(t);
	f.writeContext({
		schemaVersion: 1,
		projects: [
			{ project: "app", paths: ["/private-path-secret", "/same-name-secret"], mode: "harness" },
			{ project: "native", paths: ["/private-path-secret/vendor"], mode: "native" },
			{ project: "concierge", paths: ["/concierge-path-secret"], mode: "concierge" },
		],
		sessions: [
			{ sessionId, project: "app", cwd, worktreeRoot: "/worktrees-secret/111" },
			{ sessionId: "native-session", project: "native", cwd: "/private-path-secret/vendor" },
			{ sessionId: "concierge-session", project: "concierge", cwd: "/concierge-path-secret" },
		],
		outOfScopeSessions: ["excluded-session"],
	});
	f.write(mainFile, [
		assistant("worktree", 0, [], { cwd: "/worktrees-secret/111/sub", isSidechain: undefined }),
		assistant("mismatch", 1, [], { cwd: "/private-path-secret/vendor" }),
	]);
	f.write("another/unverified-session.jsonl", [
		assistant("registered-only", 2, [], { cwd: "/same-name-secret", sessionId: "unverified-session" }),
		assistant("path-prefix-only", 3, [], { cwd: "/same-name-secret-suffix", sessionId: "unverified-session" }),
	]);
	f.write("another/excluded-session.jsonl", [assistant("out", 4, [], { sessionId: "excluded-session", cwd })]);
	f.write("another/native-session.jsonl", [
		user(0, patrol, { sessionId: "native-session", cwd: "/private-path-secret/vendor" }),
		assistant("native-call", 9, [], { sessionId: "native-session", cwd: "/private-path-secret/vendor" }),
	]);
	const concierge = { sessionId: "concierge-session", cwd: "/concierge-path-secret" };
	f.write("another/concierge-session.jsonl", [
		user(0, patrol, { ...concierge, turnOrigin: "scheduled" }),
		assistant("concierge-ordinary", 9, [], concierge),
		user(10, "<command-name>/discord-loop-engine:concierge</command-name>", { ...concierge, turnOrigin: "scheduled" }),
		assistant("concierge-scheduled", 11, [], concierge),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.scopes.dle.totals.calls, 4);
	assert.equal(j.scopes.dle.subtotals.project.app.calls, 1);
	assert.equal(j.scopes.dle.subtotals.project.native.calls, 1);
	assert.equal(j.scopes.dle.subtotals.project.concierge.calls, 2);
	assert.equal(j.scopes.dle.coverage.reasons.actor["layout-only"].calls, 1);
	assert.equal(j.scopes.unverified.totals.calls, 3);
	assert.equal(j.scopes.unverified.coverage.reasons.project["registered-path-only"].calls, 1);
	assert.equal(j.scopes.unverified.coverage.reasons.project["session-cwd-mismatch"].calls, 1);
	assert.equal(j.scopes["out-of-scope"].totals.calls, 1);
	assert.equal(j.subtotals.phase.patrol.calls, 1);
	assert.doesNotMatch(r.stdout + r.stderr, /secret/);
});

test("別ファイルの同着同 ID の工程が違う場合は unknown にまとめる", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		assistant("start", 0, [phase("design", "designing")]),
		user(1, [success("design", "designing")]),
		assistant("same-call", 2),
	]);
	f.write(`copy/${sessionId}.jsonl`, [
		assistant("start-copy", 0, [phase("impl", "implementing")]),
		user(1, [success("impl", "implementing")]),
		assistant("same-call", 2),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.totals.calls, 3);
	assert.equal(j.inputStatus.duplicateRows, 1);
	assert.equal(j.coverage.reasons.phase["conflicting-candidates"].calls, 1);
});

test("読み取り中の追記・切り詰め・置換を fd とパスで区別する", (t) => {
	const f = fixture(t);
	for (const mutation of ["appendedFiles", "truncatedFiles", "replacedFiles"] as const) {
		const file = f.write(mainFile, [{ one: true }, { two: true }]);
		const diagnostics: Diagnostics = {};
		const [source] = sources(f.root, diagnostics);
		assert.ok(source);
		const records: unknown[] = [];
		const stable = readRows(source, diagnostics, (row) => {
			records.push(row);
			if (records.length !== 1) return;
			if (mutation === "appendedFiles") appendFileSync(file, '{"new":true}\n');
			if (mutation === "truncatedFiles") truncateSync(file, 0);
			if (mutation === "replacedFiles") {
				renameSync(file, path.join(f.root, "previous-secret"));
				writeFileSync(file, '{"replacement":true}\n');
			}
		});
		assert.equal(diagnostics[mutation], 1);
		assert.equal(stable, mutation === "appendedFiles");
		assert.deepEqual(records, [{ one: true }, { two: true }], "読み取り開始時点の fd だけを見る");
	}
});

test("bin/dle の読み取り中に中断された場合は成功出力を残さない", (t) => {
	const f = fixture(t);
	const file = f.write(mainFile, [assistant("first", 0)]);
	const before = readFileSync(file);
	const hook = path.join(f.home, "interrupt.mjs");
	writeFileSync(
		hook,
		`import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const read = fs.readSync;
		fs.readSync = function (...args) {
			const target = fs.readlinkSync("/proc/self/fd/" + args[0]);
			if (target === ${JSON.stringify(file)}) process.kill(process.pid, "SIGTERM");
			return read.apply(this, args);
		};
		syncBuiltinESMExports();`,
	);
	const r = spawnSync("bin/dle", f.args, {
		encoding: "utf8",
		timeout: 30000,
		env: { ...process.env, NODE_OPTIONS: `--import=${hook}` },
	});
	assert.equal(r.signal, "SIGTERM", r.stderr);
	assert.equal(r.stdout, "");
	assert.deepEqual(readFileSync(file), before);
});

test("Agent の固定レビュー依頼と照合済みの子からレビューを判定する", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		user(0, "start"),
		assistant("launch-review", 1, [
			tool("review-tool-secret", "Agent", {
				description: "検証役",
				prompt:
					"候補ファイル /private-path-secret/app-111-review-spec-candidate.md\n候補: project=app issue=#111 kind=spec",
			}),
		]),
		user(5, [result("review-tool-secret", "agentId: reviewer-secret")]),
		assistant("other", 6, [
			tool("unmatched-agent-tool", "Agent", {
				description: "検証役",
				prompt:
					"候補ファイル /private-path-secret/app-111-review-spec-candidate.md\n候補: project=app issue=#112 kind=spec",
			}),
		]),
		user(9, [result("unmatched-agent-tool", "agentId: unrelated-secret")]),
	]);
	f.write(childFile("reviewer-secret"), [
		assistant("good-review", 2, [], { isSidechain: true, agentId: "reviewer-secret" }),
	]);
	f.write(childFile("unrelated-secret"), [
		assistant("bad-review", 7, [], { isSidechain: true, agentId: "unrelated-secret" }),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.review.calls, 1);
	assert.equal(j.evidence.review.kinds.spec.calls, 1);
	assert.equal(j.evidence.review.roles.verifier.calls, 1);
	assert.equal(j.evidence.review.attempts.spec.samples, 1);
	assert.doesNotMatch(r.stdout + r.stderr, /secret|#111|#112/);
});

test("成功した Codex 起動と権限・コマンド失敗を区別する", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		user(0, "start"),
		assistant("start-spec", 1, [
			command(
				"spec-launch",
				'harness-codex start "codex-spec-111" /private-path-secret/w /private-path-secret/w/.harness/prompt-spec-111.md',
			),
		]),
		user(2, [result("spec-launch", "started: codex-spec-111 (@1)")]),
		assistant("spec", 3, [
			command(
				"impl-launch",
				"harness-codex start codex-impl-111 /private-path-secret/w /private-path-secret/w/.harness/prompt-impl-111.md",
			),
		]),
		user(4, [result("impl-launch", "reason=launch-failed")]),
		assistant("still-spec", 5),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.design.calls, 2);
	assert.equal(j.subtotals.phase.implementation.calls, 0);
	assert.equal(j.evidence.markers.unconfirmedWorkMarkers, 1);
});

test("読取不能・入力ルートの symlink・空ファイルを通常の空期間と区別する", (t) => {
	const f = fixture(t);
	const rootLink = path.join(f.home, "linked-home");
	mkdirSync(rootLink);
	symlinkSync(f.root, path.join(rootLink, "projects"));
	assert.equal(f.run(f.args.map((arg) => (arg === f.home ? rootLink : arg))).status, 1);
	f.write(mainFile, []);
	const empty = f.run();
	assert.equal(empty.status, 3, empty.stderr);
	assert.equal(JSON.parse(empty.stdout).inputStatus.emptyFiles, 1);
	f.write(mainFile, [assistant("valid", 0)]);
	const unreadable = path.join(f.root, "unreadable-secret");
	mkdirSync(unreadable, { mode: 0o000 });
	try {
		if (process.getuid?.() !== 0) {
			const r = f.run();
			assert.equal(r.status, 3, r.stderr);
			assert.equal(JSON.parse(r.stdout).inputStatus.unreadableDirectories, 1);
			assert.equal(JSON.parse(r.stdout).totals.calls, 1);
			assert.doesNotMatch(r.stdout + r.stderr, /secret/);
		}
	} finally {
		chmodSync(unreadable, 0o700);
	}
});

test("usage の項目別不正値と総計の安全整数超過を区別する", (t) => {
	const f = fixture(t);
	f.write(mainFile, [
		assistant("text", 0, [], session, { input_tokens: "2" }),
		assistant("unsafe", 1, [], session, { input_tokens: Number.MAX_SAFE_INTEGER + 1 }),
		assistant("fractional", 2, [], session, { input_tokens: 1.5 }),
		assistant("missing", 3, [], session, { output_tokens: 1 }),
		assistant("safe", 4, [], session, { input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 1 }),
	]);
	const r = f.run();
	assert.equal(r.status, 3, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.totals.usage.input, Number.MAX_SAFE_INTEGER);
	assert.equal(j.totals.weighted, "9007199254740991.10");
	assert.equal(j.inputStatus.nonNumericTokens, 1);
	assert.equal(j.inputStatus.unsafeTokens, 1);
	assert.equal(j.inputStatus.fractionalTokens, 1);
	assert.equal(j.inputStatus.missingInputTokens, 1);
	f.write(mainFile, [
		assistant("max", 0, [], session, { input_tokens: Number.MAX_SAFE_INTEGER }),
		assistant("overflow", 1, [], session, { input_tokens: 1 }),
	]);
	const fatal = f.run();
	assert.equal(fatal.status, 1, fatal.stderr);
	assert.equal(fatal.stdout, "");
});

test("実ログの書式の仮ルール（plugin 付き channel）を数える", (t) => {
	const f = fixture(t);
	const rules = (kind: string, body: string) =>
		`<channel source="plugin:discord-loop-engine:dle" kind="${kind}">\n${body}\n</channel>`;
	f.write(mainFile, [
		user(0, rules("rules", "ルール本文"), { isMeta: true }),
		user(1, [{ type: "text", text: '<channel source="dle" kind="rules">abc</channel>' }], { isMeta: true }),
		user(2, '<channel source="plugin:other:notdle" kind="rules">x</channel>', { isMeta: true }),
		assistant("a", 3),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.evidence.rules.channel.messages, 2);
});

test("窓口の定期チェックは isMeta の自由文（schedule_wakeup）で検出し、起床元の無いものは数えない", (t) => {
	const f = fixture(t);
	f.writeContext({
		schemaVersion: 1,
		projects: [{ project: "concierge", paths: ["/concierge-path-secret"], mode: "concierge" }],
		sessions: [{ sessionId: "concierge-session", project: "concierge", cwd: "/concierge-path-secret" }],
	});
	const c = { sessionId: "concierge-session", cwd: "/concierge-path-secret" };
	const meta = { ...c, isMeta: true, turnOrigin: "scheduled", wakeupSource: "schedule_wakeup" };
	f.write("another/concierge-session.jsonl", [
		user(0, "窓口の定期チェック（30分おき）: 各 worker を見る", meta),
		assistant("check-1", 1, [], c),
		user(100, "worker 停止の定期チェック（memory）", meta),
		assistant("check-2", 101, [], c),
		user(200, "窓口、ちょっと確認してください", c),
		assistant("not-a-check", 201, [], c),
		user(300, "窓口の定期チェック（30分おき）", { ...c, isMeta: true, turnOrigin: "scheduled" }),
		assistant("no-wakeup", 301, [], c),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.patrol.calls, 2);
	assert.ok(Object.keys(j.evidence.patrol.conciergeChecks).length > 0);
	assert.equal(j.subtotals.phase.unknown.calls, 2);
});

test("窓口の定期チェックに続く isMeta の peer 起点（channel 依頼）は巡回に含めず、通知の isMeta は切らない", (t) => {
	const f = fixture(t);
	f.writeContext({
		schemaVersion: 1,
		projects: [{ project: "concierge", paths: ["/concierge-path-secret"], mode: "concierge" }],
		sessions: [{ sessionId: "concierge-session", project: "concierge", cwd: "/concierge-path-secret" }],
	});
	const c = { sessionId: "concierge-session", cwd: "/concierge-path-secret" };
	const check = { ...c, isMeta: true, turnOrigin: "scheduled", wakeupSource: "schedule_wakeup" };
	const peer = { ...c, isMeta: true, turnOrigin: "peer" };
	f.write("another/concierge-session.jsonl", [
		user(0, "窓口の定期チェック（30分おき）: 各 worker を見る", check),
		assistant("check", 1, [], c),
		user(10, '<channel source="plugin:discord-loop-engine:dle" kind="request">依頼</channel>', peer),
		assistant("peer-1", 11, [], c),
		assistant("peer-2", 12, [], c),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.subtotals.phase.patrol.calls, 1);
	assert.equal(j.subtotals.phase.unknown.calls, 2);
});

// implementing 成功の直後から、入力行 1 つをはさんで assistant が続く並び。
// 入力行が工程を切らなければ implementation=3・unknown=0、切れば implementation=1・unknown=2 になる。
function afterInput(f: ReturnType<typeof fixture>, input: ReturnType<typeof user>) {
	f.write(mainFile, [
		user(-2, patrol, { turnOrigin: "scheduled" }),
		assistant("transition", 0, [phase("t-impl", "implementing")]),
		user(1, [success("t-impl", "implementing")]),
		assistant("impl-1", 2),
		input,
		assistant("impl-2", 4),
		assistant("impl-3", 5),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(r.stdout).subtotals.phase;
}

const channelRequest = '<channel source="plugin:discord-loop-engine:dle" kind="request">依頼</channel>';

test("hand-back の行（isMeta・peer・channel 始まりでない）は工程を切らない", (t) => {
	const p = afterInput(fixture(t), user(3, "[Subagent hand-back] 子の結果", { isMeta: true, turnOrigin: "peer" }));
	assert.equal(p.implementation.calls, 3);
	assert.equal(p.unknown?.calls ?? 0, 0);
});

test("turnOrigin=task_notification の行は、本文が <task-notification> でなくても工程を切らない", (t) => {
	const p = afterInput(fixture(t), user(3, "バックグラウンド処理が完了しました", { turnOrigin: "task_notification" }));
	assert.equal(p.implementation.calls, 3);
	assert.equal(p.unknown?.calls ?? 0, 0);
});

test("本文が <task-notification> で始まる行は、turnOrigin が無くても工程を切らない", (t) => {
	const p = afterInput(fixture(t), user(3, "<task-notification>done</task-notification>"));
	assert.equal(p.implementation.calls, 3);
	assert.equal(p.unknown?.calls ?? 0, 0);
});

test("engine の channel 依頼（isMeta・peer・<channel source= 始まり）は工程を切る", (t) => {
	const p = afterInput(fixture(t), user(3, channelRequest, { isMeta: true, turnOrigin: "peer" }));
	assert.equal(p.implementation.calls, 1);
	assert.equal(p.unknown.calls, 2);
});

test("peer でない isMeta の行は、本文が <channel source= 始まりでも工程を切らない", (t) => {
	const p = afterInput(fixture(t), user(3, channelRequest, { isMeta: true }));
	assert.equal(p.implementation.calls, 3);
});

test("hand-back を引用しただけの人の発言・channel 依頼は工程を切る", (t) => {
	const quote = "[Subagent hand-back] を引用します";
	const human = afterInput(fixture(t), user(3, quote));
	assert.equal(human.implementation.calls, 1);
	assert.equal(human.unknown.calls, 2);
	const request = afterInput(
		fixture(t),
		user(3, `<channel source="dle" kind="request">${quote}</channel>`, { isMeta: true, turnOrigin: "peer" }),
	);
	assert.equal(request.implementation.calls, 1);
	assert.equal(request.unknown.calls, 2);
});

test("projects だけの context でも、サブエージェントは親の unverified を引き継ぐ", (t) => {
	const f = fixture(t);
	f.writeContext({
		schemaVersion: 1,
		projects: [{ project: "app", paths: ["/private-path-secret"], mode: "harness" }],
		sessions: [],
	});
	f.write(mainFile, [
		user(0, "start"),
		assistant("launch", 1, [tool("agent-tool", "Agent", { description: "child" })]),
		user(5, [result("agent-tool", "agentId: child-secret")]),
	]);
	f.write(childFile("child-secret"), [
		assistant("child-call", 2, [], { isSidechain: true, agentId: "child-secret", cwd: undefined }),
	]);
	const r = f.run();
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout);
	assert.equal(j.scopes.unverified.totals.calls, 2);
	assert.equal(j.scopes.unverified.subtotals.project.app.calls, 2);
	assert.equal(j.scopes.unverified.subtotals.project.unknown?.calls ?? 0, 0);
});

test("review の役名は鉤括弧・全角括弧・引用でも判定し、両方・無しは unknown にする", () => {
	const role = (input: Record<string, string>) => {
		const event = parseEvent(
			assistant("r", 0, [tool("x", "Agent", input)]) as Record<string, unknown>,
			{ kind: "main", namespace: "n", session: sessionId },
			false,
			{ from: 0, until: Infinity },
			{},
			{ rules: {}, markers: {} } as never,
		);
		const first = event && event.kind === "assistant" ? event.tools[0] : undefined;
		return first?.tag === "agent" ? first.role : undefined;
	};
	for (const [name, expected] of [
		["懐疑役", "skeptic"],
		["検証役", "verifier"],
	] as const) {
		for (const form of [`「${name}」`, `（${name}）`, `『${name}』`, `【${name}】`, `"${name}"`, name]) {
			assert.equal(role({ description: form }), expected, form);
			assert.equal(role({ description: "x", prompt: `あなたは${form}です` }), expected, form);
			assert.equal(role({ description: "x", prompt: `あなたは${form}として動く` }), expected, form);
		}
	}
	assert.equal(role({ description: "「懐疑役」と「検証役」" }), "unknown");
	assert.equal(role({ description: "懐疑役以外" }), "unknown");
});
