// 送信後に切れた接続は成功にも webhook への再送にもならない。
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lineReader, PROTOCOL_VERSION } from "../src/protocol.ts";

for (const mode of ["close", "error", "refused"] as const) {
	test(`notify: ${mode} の接続切断と再送の境界`, async () => {
		const home = mkdtempSync(path.join(os.tmpdir(), "dle-n-"));
		const socket = path.join(home, "engine.sock");
		writeFileSync(
			path.join(home, "config.json"),
			JSON.stringify({ socketPath: socket, channelIds: ["900"], allowedUserIds: ["111"] }),
		);
		const config = path.join(home, "harness.json");
		writeFileSync(
			config,
			JSON.stringify({ project: "test", repo: "example/project", hooks: {}, notify: { envFiles: [] } }),
		);
		let called = false;
		const server = net.createServer((s) => {
			s.on("error", () => {});
			s.on(
				"data",
				lineReader<{ type: string }>((m) => {
					if (m.type === "hello") s.write(`${JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION })}\n`);
					if (m.type === "call") {
						called = true;
						if (mode === "error") s.destroy(new Error("送信後のエラー"));
						else s.end();
					}
				}),
			);
		});
		if (mode !== "refused") await new Promise<void>((r) => server.listen(socket, r));
		else writeFileSync(socket, "stale");
		try {
			const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
				execFile(
					"bash",
					[
						"bin/harness-notify",
						"--event",
						"merge-request",
						"--title",
						"test",
						"--url",
						"https://example.test",
						"--project",
						"test",
						"--repo",
						"example/project",
					],
					{
						timeout: 5000,
						env: {
							...process.env,
							HARNESS_CONFIG: config,
							DLE_HOME: home,
							DLE_SOCKET: socket,
							DISCORD_WEBHOOK_URL: "",
							CLAUDE_PROJECT_DIR: home,
						},
					},
					(err, _out, stderr) => resolve({ code: err ? Number(err.code) : 0, stderr }),
				);
			});
			if (mode === "refused") {
				assert.equal(result.code, 3, result.stderr);
			} else {
				assert.ok(called);
				assert.equal(result.code, 4, result.stderr);
				assert.doesNotMatch(result.stderr, /webhook で投稿します/);
			}
		} finally {
			if (server.listening) await new Promise<void>((r) => server.close(() => r()));
			rmSync(home, { recursive: true, force: true });
		}
	});
}

test("M2: dle --jsonは結果JSONだけを出し、json指定をRPCへ渡さず通常のA出力も維持する", async () => {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-json-")),
		socket = path.join(home, "engine.sock");
	writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({ socketPath: socket, channelIds: ["900"], allowedUserIds: ["111"] }),
	);
	const config = path.join(home, "harness.json");
	writeFileSync(
		config,
		JSON.stringify({ project: "test", repo: "example/project", hooks: {}, notify: { envFiles: [] } }),
	);
	const result = {
		attention: "A-12",
		discord_error: { stage: "guild", reason: "fetch-failed" },
		message_id: "789",
		discord: {
			guild_id: "123",
			channel_id: "456",
			message_id: "790",
			url: "https://discord.com/channels/123/456/790",
			attachments: [],
		},
	};
	const server = net.createServer((s) =>
		s.on(
			"data",
			lineReader<{ type: string; id?: string; args?: Record<string, unknown> }>((m) => {
				if (m.type === "hello") s.write(`${JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION })}\n`);
				if (m.type === "call") {
					assert.equal(m.args?.json, undefined);
					s.end(`${JSON.stringify({ type: "result", id: m.id, ok: true, data: result })}\n`);
				}
			}),
		),
	);
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socket, resolve);
		});
		for (const json of [false, true]) {
			const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
				execFile(
					path.resolve("bin/dle"),
					[
						"notify",
						"--project",
						"test",
						"--event",
						"merge-request",
						"--title",
						"test",
						"--url",
						"https://example.test",
						...(json ? ["--json"] : []),
					],
					{
						env: {
							...process.env,
							DLE_HOME: home,
							DLE_SOCKET: socket,
							HARNESS_CONFIG: config,
							CLAUDE_PROJECT_DIR: home,
						},
					},
					(err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
				),
			);
			assert.equal(r.code, 0, r.stderr);
			if (json) assert.deepEqual(JSON.parse(r.stdout), result);
			else assert.equal(r.stdout, "A-12\n");
		}
		const forwarded = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
			execFile(
				path.resolve("bin/harness-notify"),
				[
					"--json",
					"--event",
					"merge-request",
					"--title",
					"test",
					"--url",
					"https://example.test",
					"--project",
					"test",
					"--repo",
					"example/project",
				],
				{
					env: { ...process.env, DLE_HOME: home, DLE_SOCKET: socket, HARNESS_CONFIG: config, CLAUDE_PROJECT_DIR: home },
				},
				(error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
			),
		);
		assert.equal(forwarded.code, 0, forwarded.stderr);
		assert.deepEqual(JSON.parse(forwarded.stdout), { ...result, status: "posted", source: "engine" });
	} finally {
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(home, { recursive: true, force: true });
	}
});

test("#25: dle notify --file の相対パスは呼び出し側の cwd で絶対パスにして engine へ渡す", async () => {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-rel-"));
	const socket = path.join(home, "engine.sock");
	writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({ socketPath: socket, channelIds: ["900"], allowedUserIds: ["111"] }),
	);
	let received: unknown;
	const server = net.createServer((s) => {
		s.on("error", () => {});
		s.on(
			"data",
			lineReader<{ type: string; args?: unknown }>((m) => {
				if (m.type === "hello") s.write(`${JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION })}\n`);
				if (m.type === "call") {
					received = m.args;
					s.write(`${JSON.stringify({ type: "result", id: "1", ok: true, data: { attention: "A-1" } })}\n`);
					s.end();
				}
			}),
		);
	});
	await new Promise<void>((r) => server.listen(socket, r));
	try {
		const work = path.join(home, "work");
		mkdirSync(work);
		await new Promise<void>((resolve) => {
			execFile(
				path.resolve("bin/dle"),
				["notify", "--event", "blocked", "--title", "t", "--url", "https://e.x", "--file", "./sub/../x.md"],
				{ cwd: work, timeout: 5000, env: { ...process.env, DLE_HOME: home, DLE_SOCKET: socket } },
				() => resolve(),
			);
		});
		assert.equal((received as { file?: string }).file, path.join(work, "x.md"));
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(home, { recursive: true, force: true });
	}
});

test("T11: dle notify --from_phase/--transition_id は engine へ文字列で届き、許可外のフラグと json は届かず、--json は refreshBoundary を含む結果をそのまま出す", async () => {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-phase-"));
	const socket = path.join(home, "engine.sock");
	writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({ socketPath: socket, channelIds: ["900"], allowedUserIds: ["111"] }),
	);
	const result = {
		task: "T-1",
		refreshBoundary: {
			boundary_id: "11111111-2222-3333-4444-555555555555",
			expires_at: 1234,
			project: "p",
			issue: "7",
			phase: "implementing",
		},
	};
	const received: Record<string, unknown>[] = [];
	const server = net.createServer((s) => {
		s.on("error", () => {});
		s.on(
			"data",
			lineReader<{ type: string; id?: string; args?: Record<string, unknown> }>((m) => {
				if (m.type === "hello") s.write(`${JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION })}\n`);
				if (m.type === "call") {
					received.push(m.args ?? {});
					s.end(`${JSON.stringify({ type: "result", id: m.id, ok: true, data: result })}\n`);
				}
			}),
		);
	});
	await new Promise<void>((r) => server.listen(socket, r));
	try {
		const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
		const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
			execFile(
				path.resolve("bin/dle"),
				[
					"notify",
					"--json",
					"--event",
					"phase",
					"--phase",
					"implementing",
					"--issue",
					"7",
					"--project",
					"p",
					"--from_phase",
					"designing",
					"--transition_id",
					uuid,
					"--unknown_flag",
					"x",
				],
				{ timeout: 5000, env: { ...process.env, DLE_HOME: home, DLE_SOCKET: socket } },
				(err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
			),
		);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(received[0], {
			project: "p",
			event: "phase",
			issue: "7",
			phase: "implementing",
			from_phase: "designing",
			transition_id: uuid,
		});
		assert.deepEqual(JSON.parse(r.stdout), result);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(home, { recursive: true, force: true });
	}
});

test("T10: dle notify --dispatch は engine へ文字列 D-番号で届く", async () => {
	const home = mkdtempSync(path.join(os.tmpdir(), "dle-disp-"));
	const socket = path.join(home, "engine.sock");
	writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({ socketPath: socket, channelIds: ["900"], allowedUserIds: ["111"] }),
	);
	const received: Record<string, unknown>[] = [];
	const server = net.createServer((s) => {
		s.on("error", () => {});
		s.on(
			"data",
			lineReader<{ type: string; id?: string; args?: Record<string, unknown> }>((m) => {
				if (m.type === "hello") s.write(`${JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION })}\n`);
				if (m.type === "call") {
					received.push(m.args ?? {});
					s.end(
						`${JSON.stringify({ type: "result", id: m.id, ok: true, data: { dispatch: { id: "D-3", result: "closed" } } })}\n`,
					);
				}
			}),
		);
	});
	await new Promise<void>((r) => server.listen(socket, r));
	try {
		const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
			execFile(
				path.resolve("bin/dle"),
				["notify", "--json", "--project", "p", "--event", "info", "--body", "b", "--dispatch", "D-3"],
				{ timeout: 5000, env: { ...process.env, DLE_HOME: home, DLE_SOCKET: socket } },
				(err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
			),
		);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(received[0], { project: "p", event: "info", body: "b", dispatch: "D-3" });
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(home, { recursive: true, force: true });
	}
});
