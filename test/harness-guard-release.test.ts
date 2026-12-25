import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { classifyReleaseCommand, type ReleaseGuardResult } from "../src/harness-guard-release.ts";

const cli = path.resolve(import.meta.dirname, "../src/harness-guard-release.ts");
const classify = (command: string) => classifyReleaseCommand(command, "v*");

function expectAll(expected: ReleaseGuardResult, commands: string[]) {
	for (const command of commands) assert.equal(classify(command), expected, command);
}

test("不正な tagPattern では、どのコマンドでも skip（宣言なしと同じに扱う）", () => {
	for (const pattern of ["*", "?*", "v[", "", "a b"])
		for (const command of ["git push --tags", "git tag -d v1", "gh release create v1", "echo ok"])
			assert.equal(classifyReleaseCommand(command, pattern), "skip", `${pattern} ${command}`);
});

test("tag-push: タグの push と削除", () => {
	expectAll("tag-push", [
		"git push --tags",
		"git push origin refs/tags/v1",
		"git push origin :refs/tags/v1",
		'git push origin "refs/tags/$T"',
		"git push origin tag v9",
		"git -c k=v push --tags",
		"/usr/bin/git push --follow-tags origin main",
		"git push --delete origin refs/tags/v1",
		"git -C /tmp/r push origin +refs/tags/v1",
		"git push origin HEAD:refs/tags/v1",
		"git push --mirror",
	]);
});

test("tag-ref: ローカルのタグの作成・削除と update-ref", () => {
	expectAll("tag-ref", [
		"git tag v1",
		"git tag -a v1 -m x",
		"git --no-pager tag -d v1",
		"git tag -l -d v1",
		"git tag -f v1",
		"git update-ref refs/tags/v9 HEAD",
		"git update-ref -d refs/tags/v9",
		"git update-ref --stdin",
	]);
});

test("release-write・api-write: Release とタグの書き込み", () => {
	expectAll("release-write", ["gh release create v1", "gh -R o/r release delete v1", "gh release edit v1 --draft"]);
	expectAll("api-write", [
		"gh api -XDELETE repos/o/r/git/refs/tags/v1",
		"gh api repos/o/r/releases -f tag_name=v1",
		"gh api --method post repos/o/r/git/refs -f ref=refs/tags/v1",
	]);
});

test("pass: 引用符の中の本文・別コマンドの引数・ブランチ・一覧・読取り", () => {
	expectAll("pass", [
		'git commit -m "docs: git tag の手順"',
		'gh pr create --body "see gh release create docs"',
		"git fetch --tags && git push -u origin fix/issue-3",
		"git push origin vendor-x",
		"git push -u origin v-next",
		"git push origin HEAD:v2-branch",
		"git log --tags",
		"git describe --tags",
		"git tag",
		"git tag -l 'v*'",
		"git tag --points-at HEAD",
		"git update-ref refs/heads/x HEAD",
		"gh release view v1",
		"gh api repos/o/r/releases",
		'echo "git push --tags"',
		'harness-phase 3 blocked --comment-file x --summary "git push origin :refs/tags/v1 を人が実行"',
		"harness-release 3 --tag v1.2.3 --attention A-1",
		"git status",
	]);
});

test("連結: 入口の後ろに繋いだタグ操作も止まる", () => {
	assert.equal(
		classify("harness-release 3 --tag v1.2.3 --attention A-1; git push origin :refs/tags/v1.2.3"),
		"tag-push",
	);
	assert.equal(classify("harness-merge 3 && git tag -d v1"), "tag-ref");
	assert.equal(classify("harness-phase 3 blocked --comment-file x | gh release delete v1"), "release-write");
});

test("分割できない入力: 代替の検査（断片の先頭が git / gh のときだけ）", () => {
	assert.equal(classify("(cd /tmp/r && git push --tags)"), "tag-push");
	assert.equal(classify("x=$(git push --tags)"), "tag-push");
	assert.equal(classify("git commit -m \"$(printf 'docs: git tag の手順')\""), "pass");
	// 許容する誤検知: 本文の行頭が git tag … なら、散文でもコマンドの形でも止まる（回避は本文のファイル経由）
	assert.equal(classify("git commit -m \"$(cat <<'EOF'\ngit tag -d v1\nEOF\n)\""), "tag-ref");
	assert.equal(classify("git commit -m \"$(cat <<'EOF'\ngit tag の手順を足した\nEOF\n)\""), "tag-ref");
});

test("限界の固定: 止めないもの（変えるときはここで気づく）", () => {
	expectAll("pass", [
		"git push origin v1.2.3",
		"git push origin --delete v1.2.3",
		"git push origin :v1.2.3",
		"bash -c 'git push --tags'",
		'eval "git tag -d v1"',
		"command git push --tags",
	]);
});

test("CLI: stdin の hook JSON と pattern から 1 語を出す。壊れた入力は pass", () => {
	const run = (input: string, pattern = "v*") =>
		spawnSync("node", [cli, pattern], { input, encoding: "utf8" }).stdout.trim();
	const hook = (command: string) => JSON.stringify({ tool_input: { command } });
	assert.equal(run(hook("git push --tags")), "tag-push");
	assert.equal(run(hook("git push --tags"), "*"), "skip");
	assert.equal(run(hook("git status")), "pass");
	assert.equal(run("not json"), "pass");
	assert.equal(run("{}"), "pass");
});
