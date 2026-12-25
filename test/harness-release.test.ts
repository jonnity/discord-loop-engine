import "./isolate.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { releaseLine } from "../src/release.ts";

const root = path.resolve(import.meta.dirname, "..");
const TAG = "v1.2.3";
const T0 = "2026-10-27T00:00:00Z";
const T2 = "2026-10-27T00:00:02Z";
const T5 = "2026-10-27T00:00:05Z";
const T11 = "2026-10-27T00:00:11Z";

// gh の最小のスタブ。状態（PR・コメント）を gh-state.json から読み、PR へのコメントだけを書き戻す
const GH_STUB = `
const fs = require("node:fs");
const file = process.env.GH_STATE;
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2);
const key = a.join(" ");
const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (key === "repo view --json nameWithOwner -q .nameWithOwner") out("example/project");
else if (key === "api user --jq .login") out("bot");
else if (a[0] === "pr" && a[1] === "list") out(s.listed ?? "5");
else if (a[0] === "pr" && a[1] === "view" && a[4] === "number,state,isCrossRepository,baseRefName,headRefOid,mergeCommit") {
	if (s.prFail) process.exit(1);
	out(s.pr);
} else if (a[0] === "pr" && a[1] === "view" && a[4] === "headRefOid,url") out({ headRefOid: s.pr.headRefOid, url: "https://github.com/example/project/pull/5" });
else if (key.startsWith("api --paginate --slurp repos/example/project/issues/5/comments")) out([s.comments]);
else if (key.startsWith("api --paginate --slurp repos/example/project/pulls/5/reviews")) out([s.reviews]);
else if (a[0] === "pr" && a[1] === "comment") {
	if (s.commentFail) process.exit(1);
	s.posted = [...(s.posted ?? []), a[a.indexOf("--body") + 1]];
	fs.writeFileSync(file, JSON.stringify(s));
} else { console.error("gh stub: unexpected: " + key); process.exit(1); }
`;

interface Opts {
	pattern?: unknown;
	/** gate の attention。null なら attention=none */
	gateAttention?: string | null;
	gateBody?: string;
	prState?: string;
	base?: string;
	cross?: boolean;
	answered?: boolean;
	answer?: string;
	summaryHasLine?: boolean;
	gateHeadOverride?: string;
	gateUpdatedAt?: string;
	ownerOk?: boolean;
	mainMoved?: boolean;
	existingTag?: "other" | "same";
	noRelease?: boolean;
	/** タグ名と末尾が重なるブランチ refs/heads/refs/tags/<TAG> */
	shadowBranch?: boolean;
}

function scenario(o: Opts = {}) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle-release-"));
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
		}).trim();
	const origin = path.join(dir, "origin.git");
	const repo = path.join(dir, "repo");
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dir, "clone", "-q", origin, repo);
	for (const kv of [
		["user.email", "t@example.com"],
		["user.name", "t"],
		["commit.gpgsign", "false"],
	] as const)
		git(repo, "config", kv[0], kv[1]);
	writeFileSync(path.join(repo, "a.txt"), "1");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-q", "-m", "first");
	git(repo, "branch", "-M", "main");
	git(repo, "push", "-q", "origin", "main");
	const first = git(repo, "rev-parse", "HEAD");
	writeFileSync(path.join(repo, "a.txt"), "2");
	git(repo, "commit", "-q", "-am", "merge commit");
	git(repo, "push", "-q", "origin", "main");
	const merge = git(repo, "rev-parse", "HEAD");
	if (o.mainMoved) {
		writeFileSync(path.join(repo, "a.txt"), "3");
		git(repo, "commit", "-q", "-am", "later");
		git(repo, "push", "-q", "origin", "main");
	}
	if (o.existingTag) git(repo, "push", "-q", "origin", `${o.existingTag === "same" ? merge : first}:refs/tags/${TAG}`);

	if (o.shadowBranch) git(repo, "push", "-q", "origin", `${first}:refs/heads/refs/tags/${TAG}`);

	const head = "b".repeat(40);
	const attention = o.gateAttention === undefined ? "A-12" : o.gateAttention;
	const line = releaseLine(TAG);
	const marker = `<!-- harness:gate phase=awaiting-merge issue=3 sha=${o.gateHeadOverride ?? head} attention=${attention ?? "none"} -->`;
	const gate = {
		id: 10,
		body: o.gateBody ?? `確認依頼\n\n${o.noRelease ? "" : line}\n\n${marker}`,
		user: { login: "bot" },
		created_at: T0,
		updated_at: o.gateUpdatedAt ?? T2,
		html_url: "https://github.com/example/project/pull/5#issuecomment-10",
	};
	const ok = {
		id: 20,
		body: "OK",
		user: { login: "owner" },
		created_at: T11,
		updated_at: T11,
		html_url: "https://github.com/example/project/pull/5#issuecomment-20",
	};
	const state = {
		pr: {
			number: 5,
			state: o.prState ?? "MERGED",
			isCrossRepository: o.cross ?? false,
			baseRefName: o.base ?? "main",
			headRefOid: head,
			mergeCommit: { oid: merge },
		},
		comments: [gate, ...(o.ownerOk ? [ok] : [])],
		reviews: [],
		posted: [] as string[],
	};
	const ghState = path.join(dir, "gh-state.json");
	writeFileSync(ghState, JSON.stringify(state));
	mkdirSync(path.join(dir, "bin"));
	writeFileSync(path.join(dir, "gh.cjs"), GH_STUB);
	writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\nexec node "${dir}/gh.cjs" "$@"\n`);
	chmodSync(path.join(dir, "bin", "gh"), 0o755);
	const config = path.join(dir, "harness.json");
	writeFileSync(
		config,
		JSON.stringify({
			project: "test",
			repo: "example/project",
			owners: ["owner"],
			notify: { envFiles: [] },
			...(o.pattern === undefined ? { release: { tagPattern: "v*" } } : { release: { tagPattern: o.pattern } }),
		}),
	);
	if (attention) {
		const summary = `概要\n\n${o.summaryHasLine === false ? "" : line}`;
		writeFileSync(
			path.join(dir, "attention.json"),
			JSON.stringify([
				{
					id: attention,
					taskId: "test#3",
					kind: "merge",
					project: "test",
					issue: "3",
					pr: "5",
					title: "承認",
					url: "https://github.com/example/project/pull/5#issuecomment-10",
					summary,
					status: o.answered === false ? "open" : "resolved",
					createdAt: T0,
					...(o.answered === false ? {} : { resolvedAt: T5, answer: o.answer ?? "OK" }),
				},
			]),
		);
		writeFileSync(
			path.join(dir, "state.json"),
			JSON.stringify({ attentionSeq: Math.max(12, Number(attention.slice(2))) }),
		);
	}
	const env = {
		...process.env,
		HARNESS_CONFIG: config,
		CLAUDE_PROJECT_DIR: repo,
		DLE_HOME: dir,
		DLE_SOCKET: path.join(dir, "none.sock"),
		GH_STATE: ghState,
		PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	const run = (args: string[]) =>
		new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
			execFile(
				path.join(root, "bin", "harness-release"),
				args,
				{ cwd: repo, env, timeout: 30000 },
				(err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
			),
		);
	return {
		dir,
		merge,
		first,
		run,
		tags: () => git(repo, "ls-remote", "--tags", "origin"),
		posted: () => JSON.parse(readFileSync(ghState, "utf8")).posted as string[],
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

const okArgs = ["3", "--tag", TAG, "--attention", "A-12"];

async function expectRefusal(o: Opts, code: number, reason: string, args = okArgs) {
	const s = scenario(o);
	try {
		const r = await s.run(args);
		assert.equal(r.code, code, r.stderr);
		assert.match(r.stderr, new RegExp(`harness-release: ${reason}。push しません`));
		if (reason !== "tag-exists") assert.equal(s.tags(), "", "タグは作られない");
		assert.deepEqual(s.posted(), [], "PR にコメントしない");
		return s;
	} finally {
		s.cleanup();
	}
}

test("R1: tagPattern が未宣言なら終了 3 で何もしない", async () => {
	const s = scenario();
	try {
		const cfg = JSON.parse(readFileSync(path.join(s.dir, "harness.json"), "utf8"));
		delete cfg.release;
		writeFileSync(path.join(s.dir, "harness.json"), JSON.stringify(cfg));
		const r = await s.run(okArgs);
		assert.equal(r.code, 3);
		assert.match(r.stderr, /tag-pattern-undeclared/);
		assert.equal(s.tags(), "");
		assert.deepEqual(s.posted(), []);
	} finally {
		s.cleanup();
	}
});

test("R2: 宣言が不正（*・空・数値）なら終了 3", async () => {
	for (const pattern of ["*", "", 123]) await expectRefusal({ pattern }, 3, "tag-pattern-invalid");
});

test("R3: パターンに一致しないタグは終了 4", async () => {
	await expectRefusal({}, 4, "tag-mismatch", ["3", "--tag", "x1.0", "--attention", "A-12"]);
});

test("R4: マージされていない PR は終了 4", async () => {
	await expectRefusal({ prState: "OPEN" }, 4, "pr-not-merged");
});

test("R5: base が違う・fork の PR は終了 4", async () => {
	await expectRefusal({ base: "develop" }, 4, "base-mismatch");
	await expectRefusal({ cross: true }, 4, "pr-unavailable");
});

test("R6: 承認依頼にリリース行が無い・別タグ・2 行は終了 4", async () => {
	await expectRefusal({ noRelease: true }, 4, "release-tag-missing");
	const marker = (l: string) =>
		`${l}\n\n<!-- harness:gate phase=awaiting-merge issue=3 sha=${"b".repeat(40)} attention=A-12 -->`;
	await expectRefusal({ gateBody: marker(releaseLine("v9.9.9")) }, 4, "release-tag-mismatch");
	await expectRefusal({ gateBody: marker(`${releaseLine(TAG)}\n${releaseLine("v2")}`) }, 4, "release-tag-mismatch");
});

test("R7: A の不一致・欠落は終了 4", async () => {
	await expectRefusal({}, 4, "attention-mismatch", ["3", "--tag", TAG, "--attention", "A-2"]);
	await expectRefusal({}, 4, "attention-mismatch", ["3", "--tag", TAG]);
	await expectRefusal({ gateAttention: null, ownerOk: true }, 4, "attention-mismatch", okArgs);
});

test("R8: A が未回答・OK でないなら終了 4", async () => {
	await expectRefusal({ answered: false }, 4, "attention-not-approved");
	await expectRefusal({ answer: "NG" }, 4, "attention-not-approved");
});

test("R9: A の要約にタグの行が無ければ終了 4", async () => {
	await expectRefusal({ summaryHasLine: false }, 4, "release-tag-not-in-request");
});

test("R10: gate の sha が PR の最終 head と違えば終了 4", async () => {
	await expectRefusal({ gateHeadOverride: "c".repeat(40) }, 4, "request-missing");
});

test("R11: 承認の後に依頼コメントが更新されていたら終了 4", async () => {
	await expectRefusal({ gateUpdatedAt: "2026-10-27T00:00:09Z" }, 4, "request-changed");
});

test("R12: 別の commit を指す既存のタグは上書きせず終了 4", async () => {
	const s = scenario({ existingTag: "other" });
	try {
		const r = await s.run(okArgs);
		assert.equal(r.code, 4, r.stderr);
		assert.match(r.stderr, /tag-exists/);
		assert.match(s.tags(), new RegExp(`${s.first}\\s+refs/tags/${TAG}`));
		assert.deepEqual(s.posted(), []);
	} finally {
		s.cleanup();
	}
});

test("R12b: refs/heads/refs/tags/<TAG> のブランチはタグとみなさず、紛らわしいので push せず終了 4", async () => {
	const s = scenario({ shadowBranch: true });
	try {
		const r = await s.run(okArgs);
		assert.equal(r.code, 4, r.stderr);
		assert.match(r.stderr, /tag-ambiguous/);
		assert.doesNotMatch(s.tags(), new RegExp(`refs/tags/${TAG}`));
		assert.deepEqual(s.posted(), []);
	} finally {
		s.cleanup();
	}
});

test("R13: main が進んでいたら終了 4（タグは作らない）", async () => {
	await expectRefusal({ mainMoved: true }, 4, "main-moved");
});

test("R14: 成功すると、マージ commit にタグを push し、PR に記録して JSON を出す", async () => {
	const s = scenario();
	try {
		const r = await s.run(okArgs);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(JSON.parse(r.stdout), { tag: TAG, commit: s.merge, pr: 5, issue: 3, state: "pushed" });
		assert.match(s.tags(), new RegExp(`${s.merge}\\s+refs/tags/${TAG}`));
		assert.equal(s.posted().length, 1);
		assert.match(s.posted()[0] ?? "", /v1\.2\.3/);
	} finally {
		s.cleanup();
	}
});

test("R14b: gate が attention=none の運用は PR 上の OK で push できる（--attention は付けない）", async () => {
	const s = scenario({ gateAttention: null, ownerOk: true });
	try {
		const r = await s.run(["3", "--tag", TAG]);
		assert.equal(r.code, 0, r.stderr);
		assert.match(s.tags(), new RegExp(`${s.merge}\\s+refs/tags/${TAG}`));
	} finally {
		s.cleanup();
	}
	await expectRefusal({ gateAttention: null, ownerOk: false }, 4, "approval-missing", ["3", "--tag", TAG]);
});

test("R15: 同じ commit に既にあれば何もせず成功（記録も重ねない）", async () => {
	const s = scenario({ existingTag: "same" });
	try {
		const r = await s.run(okArgs);
		assert.equal(r.code, 0, r.stderr);
		assert.equal(JSON.parse(r.stdout).state, "already-pushed");
		assert.deepEqual(s.posted(), []);
	} finally {
		s.cleanup();
	}
});

test("R16: 引数不正は終了 2", async () => {
	const s = scenario();
	try {
		for (const args of [
			[],
			["x", "--tag", TAG],
			["3"],
			["3", "--tag", TAG, "--pr", "x"],
			["3", "--tag", TAG, "--attention", "12"],
			["3", "--tag", TAG, "--force"],
			["3", "--tag", TAG, "--tag", TAG],
		]) {
			const r = await s.run(args);
			assert.equal(r.code, 2, JSON.stringify(args));
		}
		assert.equal(s.tags(), "");
	} finally {
		s.cleanup();
	}
});

test("R17: 入口に、force・削除・上書きの形が無い", () => {
	const text = readFileSync(path.join(root, "bin", "harness-release"), "utf8");
	for (const bad of ["--force", "+refs", "--delete", "release create", "release delete"])
		assert.equal(text.includes(bad), false, bad);
	// 空の送り元の refspec（削除の形）は無い。送り元の commit を付けた形だけがある
	assert.equal(/(^|[\s"'])\+?:refs\/tags/m.test(text), false);
	assert.equal(/git[^\n]* push /.test(text), true);
});
