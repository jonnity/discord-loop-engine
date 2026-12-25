// 設定ファイルの読み込みが保証すること:
// - git の作者は名前とメールが両方そろっているときだけ採用し、それ以外（欠落・片方・空・型違い）は未設定にする
//   （既存の config.json を壊さず、雛形の空文字は未設定として扱う）
// - reactionEmoji は未指定で未設定（engine が既定を使う）、文字列でその絵文字、false で無効（null）、それ以外は設定エラー
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_TEMPLATE, loadConfig, readSelfUpdateLenient } from "../src/config.ts";
import { socketPath } from "../src/protocol.ts";

function load(extra: Record<string, unknown>) {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-config-"));
	try {
		writeFileSync(
			path.join(home, "config.json"),
			JSON.stringify({ channelIds: ["1"], allowedUserIds: ["2"], ...extra }),
		);
		return loadConfig(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test("dispatch.overdueMinutes は未指定・不正なら 30、正の数ならその値", () => {
	assert.equal(load({}).dispatch?.overdueMinutes, 30);
	assert.equal(load({ dispatch: { overdueMinutes: 10 } }).dispatch?.overdueMinutes, 10);
	for (const v of [0, -5, "10", null])
		assert.equal(load({ dispatch: { overdueMinutes: v } }).dispatch?.overdueMinutes, 30);
});

test("git の作者は名前とメールがそろっているときだけ採用する", () => {
	assert.deepEqual(load({ git: { name: "A B", email: "a@example.com" } }).git, { name: "A B", email: "a@example.com" });
	for (const git of [
		undefined,
		null,
		{},
		{ name: "A" },
		{ email: "a@example.com" },
		{ name: "", email: "" },
		{ name: 1, email: 2 },
		"x",
	])
		assert.equal(load({ git }).git ?? null, null, JSON.stringify(git));
});

test("雛形の git は空で、未設定として読まれる（個人情報を雛形に書かない）", () => {
	assert.deepEqual(CONFIG_TEMPLATE.git, { name: "", email: "" });
	assert.equal(load({ git: CONFIG_TEMPLATE.git }).git ?? null, null);
});

test("refresh の既定値は有効・150k・180秒・30分、Codex の待機上限は120分", () => {
	const c = load({});
	assert.deepEqual(c.concierge.refresh, { enabled: true, maxTokens: 150000, maxEvents: 40, contextPercent: 15 });
	assert.deepEqual(c.worker.refresh, {
		enabled: true,
		maxTokens: 150000,
		forceMaxTokens: 250000,
		contextPercent: 15,
		idleSeconds: 180,
		cooldownMinutes: 30,
		codexIgnoreAfterMinutes: 120,
	});
	assert.deepEqual(CONFIG_TEMPLATE.concierge.refresh, {
		enabled: true,
		maxTokens: 150000,
		maxEvents: 40,
		contextPercent: 15,
	});
	assert.deepEqual(CONFIG_TEMPLATE.worker.refresh, {
		enabled: true,
		maxTokens: 150000,
		forceMaxTokens: 250000,
		contextPercent: 15,
		idleSeconds: 180,
		cooldownMinutes: 30,
		codexIgnoreAfterMinutes: 120,
	});
});

test("旧 maxEvents: 0 は全無効を保ち、enabled の明示を優先する", () => {
	assert.equal(load({ concierge: { refresh: { maxEvents: 0 } } }).concierge.refresh.enabled, false);
	assert.equal(load({ concierge: { refresh: { maxEvents: 0, enabled: true } } }).concierge.refresh.enabled, true);
	assert.equal(load({ concierge: { refresh: { enabled: false } } }).concierge.refresh.enabled, false);
});

test("負数・文字列・範囲外は既定値に戻し、0 のトークン閾値は保持する", () => {
	const c = load({
		concierge: { refresh: { maxEvents: -1, maxTokens: "100", contextPercent: 101 } },
		worker: {
			refresh: { enabled: false, maxTokens: 0, idleSeconds: -1, cooldownMinutes: "30", codexIgnoreAfterMinutes: -1 },
		},
	});
	assert.equal(c.concierge.refresh.maxEvents, 40);
	assert.equal(c.concierge.refresh.maxTokens, 150000);
	assert.equal(c.concierge.refresh.contextPercent, 15);
	assert.equal(c.worker.refresh.enabled, false);
	assert.equal(c.worker.refresh.maxTokens, 0);
	assert.equal(c.worker.refresh.idleSeconds, 180);
	assert.equal(c.worker.refresh.cooldownMinutes, 30);
	assert.equal(c.worker.refresh.codexIgnoreAfterMinutes, 120);
});

test("worker.wake.enabled は既定で true、false で上書きできる", () => {
	assert.equal(load({}).worker.wake?.enabled, true);
	assert.equal(load({ worker: { wake: { enabled: false } } }).worker.wake?.enabled, false);
	assert.equal(load({ worker: { wake: { enabled: "no" } } }).worker.wake?.enabled, true);
});

test("worker.limit は既定で有効・tailLines 12、項目単位で上書きでき、旧設定も読める", () => {
	const d = load({}).worker.limit;
	assert.equal(d?.enabled, true);
	assert.equal(d?.tailLines, 12);
	assert.ok(d && d.patterns.length > 0);
	const o = load({ worker: { limit: { enabled: false, tailLines: 5, patterns: ["^x"] } } }).worker.limit;
	assert.equal(o?.enabled, false);
	assert.equal(o?.tailLines, 5);
	assert.deepEqual(o?.patterns, ["^x"]);
	assert.deepEqual(o?.resetPatterns, d?.resetPatterns);
});

test("worker.limit の不正な正規表現は設定エラーにする", () => {
	assert.throws(() => load({ worker: { limit: { patterns: ["("] } } }), /worker\.limit\.patterns/);
	assert.throws(() => load({ worker: { limit: { resetPatterns: "x" } } }), /resetPatterns/);
});

test("worker.limit.wakeIntervalMinutes / wakeMaxAttempts は既定 30・5、上書きでき、不正値は既定に戻り、0 回は許可する", () => {
	const d = load({}).worker.limit;
	assert.equal(d?.wakeIntervalMinutes, 30);
	assert.equal(d?.wakeMaxAttempts, 5);
	const o = load({ worker: { limit: { wakeIntervalMinutes: 10.5, wakeMaxAttempts: 3 } } }).worker.limit;
	assert.equal(o?.wakeIntervalMinutes, 10.5);
	assert.equal(o?.wakeMaxAttempts, 3);
	assert.equal(load({ worker: { limit: { wakeMaxAttempts: 0 } } }).worker.limit?.wakeMaxAttempts, 0);
	for (const bad of [0, -1, "x", null, Number.NaN]) {
		assert.equal(load({ worker: { limit: { wakeIntervalMinutes: bad } } }).worker.limit?.wakeIntervalMinutes, 30);
	}
	for (const bad of [-1, 1.5, "x", null]) {
		assert.equal(load({ worker: { limit: { wakeMaxAttempts: bad } } }).worker.limit?.wakeMaxAttempts, 5);
	}
});

test("reactionEmoji は未指定で未設定、文字列でその絵文字、false で無効にでき、不正値は設定エラー", () => {
	assert.equal("reactionEmoji" in load({}), false);
	assert.equal(load({ reactionEmoji: "✅" }).reactionEmoji, "✅");
	assert.equal(load({ reactionEmoji: false }).reactionEmoji, null);
	for (const v of [1, "", "  ", true, null, ["✅"]])
		assert.throws(() => load({ reactionEmoji: v }), /reactionEmoji/, JSON.stringify(v));
});

test("dashboard の既定は無効・127.0.0.1・allowedHosts 空で、不正な値は設定エラーにする", () => {
	const d = load({}).dashboard;
	assert.deepEqual(d, { enabled: false, host: "127.0.0.1", port: 4870, allowedHosts: [] });
	assert.deepEqual(load({ dashboard: { enabled: true, port: 0, allowedHosts: ["pc.local"] } }).dashboard, {
		enabled: true,
		host: "127.0.0.1",
		port: 0,
		allowedHosts: ["pc.local"],
	});
	for (const dashboard of [
		{ enabled: "true" },
		{ enabled: 1 },
		{ port: "x" },
		{ port: 70000 },
		{ host: "" },
		{ allowedHosts: [1] },
		5,
	])
		assert.throws(() => load({ dashboard }), /dashboard/, JSON.stringify(dashboard));
});

// worker.permissionMode は未指定で auto、null でフラグを渡さない、許す値はそのまま、bypass 系などは設定エラー
test("T1: worker.permissionMode の既定と値", () => {
	assert.equal(load({}).worker.permissionMode, "auto");
	assert.equal(load({ worker: {} }).worker.permissionMode, "auto");
	assert.equal(load({ worker: { permissionMode: null } }).worker.permissionMode, null);
	assert.equal(load({ worker: { permissionMode: "acceptEdits" } }).worker.permissionMode, "acceptEdits");
	assert.equal(CONFIG_TEMPLATE.worker.permissionMode, "auto");
});

test("T5: worker.permissionMode の不正値は設定エラー", () => {
	for (const permissionMode of ["bypassPermissions", "dontAsk", "plan", "Auto", 1, true])
		assert.throws(() => load({ worker: { permissionMode } }), /worker\.permissionMode/, String(permissionMode));
});

test("worker/窓口の明示閾値と無効値fallbackを保持し、強制設定を配布しない", () => {
	for (const value of [0, 100000, 200000]) {
		const c = load({ worker: { refresh: { maxTokens: value } }, concierge: { refresh: { maxTokens: value } } });
		assert.equal(c.worker.refresh.maxTokens, value);
		assert.equal(c.concierge.refresh.maxTokens, value);
	}
	for (const value of [-1, "150000", null]) {
		const c = load({ worker: { refresh: { maxTokens: value } }, concierge: { refresh: { maxTokens: value } } });
		assert.equal(c.worker.refresh.maxTokens, 150000);
		assert.equal(c.concierge.refresh.maxTokens, 150000);
	}
	// 強制整理の閾値は worker だけ。窓口には持たせない
	assert.equal("forceMaxTokens" in CONFIG_TEMPLATE.concierge.refresh, false);
	assert.equal("forceMaxTokens" in load({}).concierge.refresh, false);
});

test("T1: forceMaxTokens は既定250000で、idle の150000と独立に上書き・0・全体OFFを保持する", () => {
	assert.equal(load({}).worker.refresh.forceMaxTokens, 250000);
	assert.equal(load({}).worker.refresh.maxTokens, 150000);
	for (const value of [0, 100000, 200000]) {
		const c = load({ worker: { refresh: { forceMaxTokens: value } } });
		assert.equal(c.worker.refresh.forceMaxTokens, value);
		assert.equal(c.worker.refresh.maxTokens, 150000);
	}
	// 全体OFFでも強制の値は保持される（enabled=false が idle・強制の両方を止める）
	const off = load({ worker: { refresh: { enabled: false } } }).worker.refresh;
	assert.equal(off.enabled, false);
	assert.equal(off.forceMaxTokens, 250000);
	// idle を0にしても強制の閾値には影響しない
	assert.equal(load({ worker: { refresh: { maxTokens: 0 } } }).worker.refresh.forceMaxTokens, 250000);
	assert.equal(
		load({ worker: { refresh: { forceMaxTokens: 0, maxTokens: 120000 } } }).worker.refresh.maxTokens,
		120000,
	);
});

test("T1: forceMaxTokens の不正な明示値は黙って既定へ戻さず、設定エラーにする", () => {
	for (const value of [-1, "250000", null, 1.5, Number.MAX_SAFE_INTEGER + 2, true, [], {}])
		assert.throws(
			() => load({ worker: { refresh: { forceMaxTokens: value } } }),
			/worker\.refresh\.forceMaxTokens/,
			JSON.stringify(value),
		);
});

function withHome(raw: unknown, fn: (home: string) => void) {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-config-su-"));
	try {
		if (raw !== undefined)
			writeFileSync(path.join(home, "config.json"), typeof raw === "string" ? raw : JSON.stringify(raw));
		fn(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}
const base = { channelIds: ["1"], allowedUserIds: ["2"] };

test("selfUpdate: 未設定と null は無効（厳格・緩い読みの両方）", () => {
	for (const extra of [{}, { selfUpdate: null }])
		withHome({ ...base, ...extra }, (home) => {
			assert.equal(loadConfig(home).selfUpdate, null);
			assert.equal(readSelfUpdateLenient(home), null);
		});
});

test("selfUpdate: 正しい値は既定（dle.service・main）を補い、~/ を展開する", () => {
	withHome({ ...base, selfUpdate: { checkout: "~/dle" } }, (home) => {
		const want = { checkout: path.join(os.homedir(), "dle"), service: "dle.service", branch: "main" };
		assert.deepEqual(loadConfig(home).selfUpdate, want);
		assert.deepEqual(readSelfUpdateLenient(home), { ...want, socketPath: socketPath(home) });
	});
	withHome({ ...base, selfUpdate: { checkout: "/opt/dle", service: "x.service", branch: "release" } }, (home) => {
		assert.deepEqual(loadConfig(home).selfUpdate, { checkout: "/opt/dle", service: "x.service", branch: "release" });
	});
});

test("selfUpdate: 不正な値は loadConfig が throw し、緩い読みは null", () => {
	const bad: unknown[] = [
		[],
		"x",
		1,
		{},
		{ checkout: 1 },
		{ checkout: "" },
		{ checkout: "rel/path" },
		{ checkout: "~" },
		{ checkout: "~user/x" },
		{ checkout: "/a", service: 1 },
		{ checkout: "/a", service: "" },
		{ checkout: "/a", service: "-x" },
		{ checkout: "/a", branch: 1 },
		{ checkout: "/a", branch: "" },
		{ checkout: "/a", branch: "-x" },
	];
	for (const selfUpdate of bad)
		withHome({ ...base, selfUpdate }, (home) => {
			assert.throws(() => loadConfig(home), /selfUpdate/);
			assert.equal(readSelfUpdateLenient(home), null);
		});
});

test("selfUpdate: config.json が無い・壊れている・他の設定が不正でも緩い読みは throw しない", () => {
	withHome(undefined, (home) => assert.equal(readSelfUpdateLenient(home), null));
	withHome("{broken", (home) => assert.equal(readSelfUpdateLenient(home), null));
	withHome({ selfUpdate: { checkout: "/a" } }, (home) => {
		assert.throws(() => loadConfig(home));
		assert.equal(readSelfUpdateLenient(home)?.checkout, "/a");
	});
});

test("selfUpdate: socketPath は config.json の値を優先し、loadConfig と一致する", () => {
	withHome({ ...base, socketPath: "/tmp/x/custom.sock", selfUpdate: { checkout: "/a" } }, (home) => {
		assert.equal(readSelfUpdateLenient(home)?.socketPath, "/tmp/x/custom.sock");
		assert.equal(loadConfig(home).socketPath, "/tmp/x/custom.sock");
	});
	withHome({ ...base, selfUpdate: { checkout: "/a" } }, (home) => {
		assert.equal(readSelfUpdateLenient(home)?.socketPath, loadConfig(home).socketPath);
	});
});
