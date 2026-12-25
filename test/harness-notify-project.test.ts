// harness-notify（stub の dle と socket）が保証すること:
// - engine へ渡すプロジェクト名は --project → DLE_PROJECT → .project → repo 名の順で決まる
// - --dispatch は --json 無しでも dle に --json を付けて結果を読み、unknown・already-closed・読めないときを stderr で警告する（exit 0・stdout 空）
// - --dispatch の無い呼び出しは dle に --json を付けない（既存の挙動）
// - engine に繋がらないとき、--dispatch は台帳で閉じていないと警告する
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(".");

async function fixture(configProject: string | null) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle-np-"));
	const bin = path.join(dir, "bin");
	mkdirSync(bin);
	mkdirSync(path.join(dir, "src"));
	copyFileSync(path.join(root, "bin/harness-notify"), path.join(bin, "harness-notify"));
	symlinkSync(path.join(root, "bin/harness-config"), path.join(bin, "harness-config"));
	writeFileSync(
		path.join(bin, "dle"),
		'#!/bin/bash\nprintf "%s\\n" "$@" > "$STUB_ARGS"\nfor a in "$@"; do [ "$a" = --json ] && printf "%s" "$STUB_JSON"; done\nexit 0\n',
		{ mode: 0o755 },
	);
	const config = path.join(dir, "harness.json");
	writeFileSync(
		config,
		JSON.stringify({
			...(configProject ? { project: configProject } : {}),
			repo: "o/repo-name",
			notify: { envFiles: [] },
		}),
	);
	const sock = path.join(dir, "e.sock");
	const server = net.createServer();
	await new Promise<void>((r) => server.listen(sock, r));
	const argsFile = path.join(dir, "args");
	const run = (args: string[], env: Record<string, string>, withSocket = true) =>
		new Promise<{ code: number; stdout: string; stderr: string; args: string[] }>((resolve) =>
			execFile(
				path.join(bin, "harness-notify"),
				["--event", "info", "--title", "t", "--url", "https://e.x", "--body", "b", ...args],
				{
					cwd: dir,
					env: {
						...process.env,
						CLAUDE_PROJECT_DIR: dir,
						HARNESS_CONFIG: config,
						DLE_SOCKET: withSocket ? sock : path.join(dir, "none.sock"),
						DISCORD_WEBHOOK_URL: "",
						DLE_PROJECT: "",
						STUB_ARGS: argsFile,
						...env,
					},
					timeout: 10000,
				},
				(err, stdout, stderr) => {
					let seen: string[] = [];
					try {
						seen = readFileSync(argsFile, "utf8").split("\n");
					} catch {}
					resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr, args: seen });
				},
			),
		);
	const close = async () => {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(dir, { recursive: true, force: true });
	};
	return { run, close };
}

const projectOf = (args: string[]) => args[args.indexOf("--project") + 1];

test("T14(1): プロジェクト名は --project → DLE_PROJECT → .project → repo 名の順", async () => {
	const f = await fixture("configured");
	const g = await fixture(null);
	try {
		assert.equal(projectOf((await f.run(["--project", "x"], { DLE_PROJECT: "env" })).args), "x");
		assert.equal(projectOf((await f.run([], { DLE_PROJECT: "env" })).args), "env");
		assert.equal(projectOf((await f.run([], {})).args), "configured");
		assert.equal(projectOf((await g.run([], {})).args), "repo-name");
	} finally {
		await f.close();
		await g.close();
	}
});

test("T14(2)(3)(4): --dispatch は --json 無しでも結果を読んで警告し、無いときは --json を付けない", async () => {
	const f = await fixture("p");
	try {
		const unknown = await f.run(["--dispatch", "D-1"], { STUB_JSON: '{"dispatch":{"id":"D-1","result":"unknown"}}' });
		assert.equal(unknown.code, 0, unknown.stderr);
		assert.ok(unknown.args.includes("--json"));
		assert.equal(unknown.args[unknown.args.indexOf("--dispatch") + 1], "D-1");
		assert.equal(unknown.stdout, "");
		assert.match(unknown.stderr, /D-1 を照合できませんでした（project=p）/);
		const closed = await f.run(["--dispatch", "D-1"], {
			STUB_JSON: '{"dispatch":{"id":"D-1","result":"already-closed"}}',
		});
		assert.equal(closed.code, 0);
		assert.match(closed.stderr, /知らせ済み/);
		const bad = await f.run(["--dispatch", "D-1"], { STUB_JSON: "{}" });
		assert.equal(bad.code, 0);
		assert.match(bad.stderr, /読めませんでした/);
		const ok = await f.run(["--dispatch", "D-1"], { STUB_JSON: '{"dispatch":{"id":"D-1","result":"closed"}}' });
		assert.doesNotMatch(ok.stderr, /照合できません|知らせ済み|読めませんでした/);
		const plain = await f.run([], {});
		assert.equal(plain.code, 0);
		assert.ok(!plain.args.includes("--json"));
		assert.ok(!plain.args.includes("--dispatch"));
		const json = await f.run(["--json", "--dispatch", "D-1"], {
			STUB_JSON: '{"dispatch":{"id":"D-1","result":"closed"}}',
		});
		const out = JSON.parse(json.stdout);
		assert.equal(out.status, "posted");
		assert.deepEqual(out.dispatch, { id: "D-1", result: "closed" });
	} finally {
		await f.close();
	}
});

test("T14(5)/T11: socket が無ければ --dispatch は台帳で閉じていないと警告する。形式違い・info 以外は exit 2", async () => {
	const f = await fixture("p");
	try {
		const r = await f.run(["--dispatch", "D-1"], {}, false);
		assert.equal(r.code, 3);
		assert.match(r.stderr, /D-1 は台帳で閉じていません/);
		for (const bad of ["abc", "D-0", "D-1x"]) assert.equal((await f.run(["--dispatch", bad], {})).code, 2, bad);
	} finally {
		await f.close();
	}
});
