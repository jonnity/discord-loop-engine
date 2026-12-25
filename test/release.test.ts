import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import {
	MERGE_AUTO_MODE_ALLOW,
	matchesTagPattern,
	parseReleaseLines,
	releaseLine,
	releaseTagPattern,
	workerSettingsJson,
} from "../src/release.ts";

const cli = path.resolve(import.meta.dirname, "../src/release.ts");
const check = (...args: string[]) => spawnSync("node", [cli, ...args], { encoding: "utf8" });

test("releaseTagPattern: 未宣言・宣言・不正を分ける", () => {
	for (const p of [null, {}, { release: null }, { release: {} }, { release: { tagPattern: null } }])
		assert.deepEqual(releaseTagPattern(p), { state: "undeclared" });
	for (const pattern of ["mc-ui-v*", "v*", "release/v?.*"])
		assert.deepEqual(releaseTagPattern({ release: { tagPattern: pattern } }), { state: "declared", pattern });
	for (const bad of ["", "*", "?*", 123, ["v*"], "v [", "v[", "a b", "v".repeat(101)])
		assert.equal(releaseTagPattern({ release: { tagPattern: bad } }).state, "invalid", JSON.stringify(bad));
	assert.equal(releaseTagPattern({ release: "v*" }).state, "invalid");
});

test("matchesTagPattern: * は / を含む任意の列、? は 1 文字（bash の [[ == ]] と同じ）", () => {
	assert.equal(matchesTagPattern("v1.2.3", "v*"), true);
	assert.equal(matchesTagPattern("mc-ui-v1", "mc-ui-v*"), true);
	assert.equal(matchesTagPattern("v1/x/y", "v*"), true);
	assert.equal(matchesTagPattern("w1", "v*"), false);
	assert.equal(matchesTagPattern("v1.2", "v?.?"), true);
	assert.equal(matchesTagPattern("v10.2", "v?.?"), false);
	assert.equal(matchesTagPattern("vx1", "v.1"), false, ". はリテラル");
	assert.equal(matchesTagPattern("v1", "v1"), true);
});

test("workerSettingsJson: $defaults と merge の文面。宣言があるときだけタグの文面を足す", () => {
	const off = JSON.parse(workerSettingsJson("p", { state: "undeclared" }));
	assert.deepEqual(off.autoMode.allow, ["$defaults", MERGE_AUTO_MODE_ALLOW]);
	assert.deepEqual(JSON.parse(workerSettingsJson("p", { state: "invalid", reason: "x" })), off);
	const on = JSON.parse(workerSettingsJson("proj", { state: "declared", pattern: "v*" }));
	assert.equal(on.autoMode.allow.length, 3);
	assert.equal(on.autoMode.allow[0], "$defaults");
	assert.match(on.autoMode.allow[2], /project proj/);
	assert.match(on.autoMode.allow[2], /`v\*`/);
	assert.match(on.autoMode.allow[2], /harness-release/);
	assert.doesNotMatch(on.autoMode.allow[1], /harness-release/);
});

test("releaseLine と parseReleaseLines の往復。似た行は数えない", () => {
	const line = releaseLine("v1.2.3");
	assert.deepEqual(parseReleaseLines(`本文\n\n${line}\n`), ["v1.2.3"]);
	assert.deepEqual(parseReleaseLines(`${line}\n${releaseLine("v2")}`), ["v1.2.3", "v2"]);
	assert.deepEqual(parseReleaseLines(` ${line}`), []);
	assert.deepEqual(parseReleaseLines(`${line} `), []);
	assert.deepEqual(parseReleaseLines(line.replace("（", "(").replace("）", ")")), []);
	assert.deepEqual(parseReleaseLines("リリース: マージ後にタグ `a b` を push して公開します（公開は CI）"), []);
});

test("CLI check-tag: 宣言が正しく一致するときだけ 0。releaseTagPattern と判定が揃う", () => {
	assert.equal(check("check-tag", "v*", "v1.0").status, 0);
	assert.equal(check("check-tag", "v*", "w1").status, 2);
	for (const bad of ["", "*", "v["]) {
		assert.equal(check("check-tag", bad, "v1").status, 2, bad);
		assert.equal(releaseTagPattern({ release: { tagPattern: bad } }).state, "invalid");
	}
	assert.equal(check("check-pattern", "v*").status, 0);
	assert.equal(check("check-pattern", "*").status, 2);
});
