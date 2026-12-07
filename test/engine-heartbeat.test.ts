import "./isolate.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PROTOCOL_VERSION } from "../src/protocol.ts";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "src/engine-heartbeat.ts");
const fakeUrl = "https://hc-ping.com/" + "00000000-0000-4000-8000-000000000000";
const ipcMs = 3_000;
const httpMs = 8_000;
const retryMs = [120_000, 180_000] as const;
const totalMs = 345_000;

// 子には実ネットワークへ転送する分岐を持たせず、待ち時間と時計をシナリオごとに制御する。
const preloader = `
import assert from "node:assert/strict";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
const config = JSON.parse(process.env.HEARTBEAT_FIXTURE);
const nativeTimeout = globalThis.setTimeout;
const nativeEmit = Socket.prototype.emit;
const received = new WeakSet();
const mark = (event, value) => appendFileSync(config.trace, JSON.stringify([event, value]) + "\\n");
let monotonic = 0;
let wall = 0;
let posts = 0;
Object.defineProperty(performance, "now", { value: () => monotonic });
Date.now = () => 1_800_000_000_000 + monotonic + wall;
Socket.prototype.emit = function (event, ...args) {
	if (event === "data" && this.__heartbeatFixture && !received.has(this)) {
		received.add(this);
		if (config.clock === "ipc-forward") wall = 346_000;
		if (config.clock === "worst-case") monotonic += 2_999;
	}
	return nativeEmit.call(this, event, ...args);
};
const nativeConnect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
	this.__heartbeatFixture = true;
	return nativeConnect.apply(this, args);
};
globalThis.setTimeout = (fn, ms, ...args) => {
	mark("timer", ms);
	if (ms === 345_000) return nativeTimeout(fn, config.clock === "total-timeout" ? 1_000 : 7_500, ...args);
	if (ms === 120_000 && config.clock === "sleep-during-wait") {
		nativeTimeout(() => { wall = 346_000; }, 75).unref();
		return nativeTimeout(fn, 6_000, ...args);
	}
	if (ms === 120_000 && (config.waitSignal || config.clock === "total-timeout")) {
		return nativeTimeout(fn, 6_000, ...args);
	}
	const fire = () => {
		monotonic += ms;
		if (ms >= 100_000 && config.clock === "wait-forward") wall = 346_000;
		if (ms >= 100_000 && config.clock === "wait-backward") {
			monotonic = 346_000;
			wall = -400_000;
		}
		fn(...args);
	};
	if (config.lateSocket && ms === 120_000) {
		const watch = () => {
			if (existsSync(config.socket)) fire();
			else nativeTimeout(watch, 3).unref();
		};
		return nativeTimeout(watch, 3);
	}
	return nativeTimeout(fire, ms <= 8_000 ? 450 : 30, ...args);
};
globalThis.fetch = async (url, init) => {
	mark("request", String(url) === config.url && init.method === "POST" && init.redirect === "error");
	assert.equal(String(url) === config.url, true);
	assert.equal(init.method, "POST");
	assert.equal(init.redirect, "error");
	assert.ok(init.body === undefined || init.body === "");
	assert.ok(init.signal instanceof AbortSignal);
	const reply = config.replies[posts++];
	mark("post", monotonic);
	if (reply === "error" || reply === "redirect") throw new Error(config.url);
	if (reply === "timeout") {
		return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
	}
	if (reply === "body-timeout" || reply === "body-error") {
		let first = true;
		const body = new ReadableStream({
			start(controller) {
				init.signal.addEventListener("abort", () => {
					mark("http-abort", true);
					controller.error(init.signal.reason);
				});
			},
			pull(controller) {
				if (first) {
					first = false;
					controller.enqueue(Buffer.from("OK"));
				} else if (reply === "body-error") controller.error(new Error(config.url));
			},
		});
		return new Response(body);
	}
	const [status, content] = reply ?? [500, ""];
	return new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(Buffer.from(content.slice(0, 1)));
			controller.enqueue(Buffer.from(content.slice(1)));
			controller.close();
		},
		cancel() { mark("http-cancel", true); },
	}), { status });
};
process.on("exit", (code) => writeFileSync(config.exitFile, JSON.stringify({ code, pid: process.pid, monotonic, posts })));
nativeTimeout(() => process.exit(98), 8_000).unref();
`;

const parentFixture = `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, process.argv.slice(2), { stdio: "ignore" });
child.unref();
child.once("spawn", () => {
	console.log(child.pid);
	process.exitCode = 17;
});
`;

const welcome = JSON.stringify({ type: "welcome", role: "cli", permissionRelay: false });
type Reply = [number, string] | "timeout" | "body-timeout" | "body-error" | "error" | "redirect";
type Ipc = "absent" | "refused" | "late" | "silent" | "eof" | "stops-after-welcome" | string[];
type Scenario = {
	code: number;
	result: string;
	rounds: number;
	posts: number;
	hello?: number;
	ipc?: Ipc;
	replies?: Reply[];
	waits?: readonly number[];
	credential?: string | null;
	args?: string[];
	clock?: "ipc-forward" | "wait-forward" | "wait-backward" | "total-timeout" | "worst-case" | "sleep-during-wait";
	waitSignal?: boolean;
	virtualMs?: number;
	mode?: "SIGHUP" | "SIGINT" | "SIGTERM" | "group" | "parent" | "pipe" | "SIGKILL";
};

function readTrace(file: string): [string, number | boolean][] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function until(predicate: () => boolean) {
	const deadline = performance.now() + 5_000;
	while (!predicate()) {
		assert.ok(performance.now() < deadline, "fixture の待機期限");
		await delay(5);
	}
}

function running(pid: number) {
	try {
		return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function trial(scenario: Scenario) {
	const dir = mkdtempSync("/tmp/dle105-");
	const socket = path.join(dir, "ipc.sock");
	const traceFile = path.join(dir, "trace");
	const exitFile = path.join(dir, "exit");
	const fixture = path.join(dir, "preload.mjs");
	const credential = path.join(dir, "ping-url");
	const wrapper = path.join(dir, "parent.mjs");
	const started = performance.now();
	assert.deepEqual(readTrace(traceFile), []);
	writeFileSync(fixture, preloader);
	writeFileSync(wrapper, parentFixture);
	if (scenario.credential !== null) writeFileSync(credential, scenario.credential ?? `${fakeUrl}\n`, { mode: 0o600 });

	const connections = new Set<Socket>();
	const ipcProblems: string[] = [];
	let hellos = 0;
	const server = createServer((client) => {
		connections.add(client);
		client.once("close", () => connections.delete(client));
		client.on("error", () => {});
		client.once("data", (chunk: Buffer) => {
			hellos++;
			try {
				const lines = chunk.toString().split("\n");
				assert.equal(lines.length, 2);
				assert.equal(lines[1], "");
				const hello = JSON.parse(lines[0] ?? "");
				assert.deepEqual(hello, {
					type: "hello",
					protocol: PROTOCOL_VERSION,
					role: "cli",
					pid: hello.pid,
					cwd: dir,
				});
				assert.ok(Number.isInteger(hello.pid) && hello.pid > 0);
			} catch {
				ipcProblems.push("hello が不正");
			}
			if (scenario.ipc === "silent") return;
			if (scenario.ipc === "eof") {
				client.end();
				return;
			}
			const answer = Array.isArray(scenario.ipc)
				? scenario.ipc[Math.min(hellos - 1, scenario.ipc.length - 1)]
				: welcome;
			if (!answer) {
				client.end();
				return;
			}
			client.write(answer.slice(0, 3));
			setImmediate(() => {
				if (!client.destroyed) client.write(`${answer.slice(3)}\n`);
				if (scenario.ipc === "stops-after-welcome") server.close();
			});
		});
	});
	const listen = async () => {
		server.listen(socket);
		await once(server, "listening");
	};
	const ipc = scenario.ipc ?? "ready";
	try {
		if (ipc === "refused") {
			// bind した fixture が close を呼ばずに終了し、接続拒否される pathname を残す。
			const stale = spawnSync(process.execPath, [
				"--input-type=module",
				"-e",
				'import { createServer } from "node:net"; createServer().listen(process.argv[1], () => process.exit(0));',
				socket,
			]);
			assert.equal(stale.status, 0);
			assert.ok(existsSync(socket));
		} else if (ipc !== "absent" && ipc !== "late") await listen();

		const argv = [`--import=${pathToFileURL(fixture)}`, entry, ...(scenario.args ?? [socket])];
		const child = spawn(process.execPath, scenario.mode === "parent" ? [wrapper, ...argv] : argv, {
			cwd: dir,
			detached: true,
			env: {
				...process.env,
				CREDENTIALS_DIRECTORY: dir,
				HEARTBEAT_FIXTURE: JSON.stringify({
					url: fakeUrl,
					replies: scenario.replies ?? [[200, "OK"]],
					trace: traceFile,
					exitFile,
					socket,
					lateSocket: ipc === "late",
					clock: scenario.clock,
					waitSignal: scenario.waitSignal,
				}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const closed = once(child, "close");
		if (scenario.mode === "pipe") child.stdout.destroy();
		else
			child.stdout.on("data", (chunk) => {
				stdout += chunk;
			});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		assert.ok(child.pid);
		let pid = child.pid;
		if (ipc === "late") {
			await until(() => readTrace(traceFile).some(([event, value]) => event === "timer" && value === retryMs[0]));
			await listen();
		}
		if (scenario.mode === "parent") {
			assert.deepEqual(await closed, [17, null]);
			pid = Number(stdout);
			assert.ok(Number.isInteger(pid) && pid > 0 && pid !== child.pid);
			await until(() => existsSync(exitFile) && !running(pid));
		} else if (scenario.mode && scenario.mode !== "pipe") {
			await until(() =>
				scenario.waitSignal
					? readTrace(traceFile).some(([event, value]) => event === "timer" && value === retryMs[0])
					: hellos === 1,
			);
			// シグナルは新しいセッションで起動し、PID とグループを照合した fixture だけに送る。
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ");
			assert.equal(Number(stat?.[2]), pid);
			if (scenario.mode === "group") process.kill(-pid, "SIGINT");
			else child.kill(scenario.mode);
		}
		if (scenario.mode === "SIGKILL") assert.deepEqual(await closed, [null, "SIGKILL"]);
		else if (scenario.mode !== "parent") assert.deepEqual(await closed, [scenario.code, null]);
		await until(() => connections.size === 0);
		assert.equal(running(pid), false);
		assert.deepEqual(ipcProblems, []);

		const trace = readTrace(traceFile);
		const posts = trace.filter(([event]) => event === "post").length;
		const timers = trace.filter(([event]) => event === "timer").map(([, value]) => value);
		assert.deepEqual(
			timers.filter((ms) => retryMs.some((retry) => retry === ms)),
			scenario.waits ?? [],
		);
		assert.equal(posts, scenario.posts);
		assert.deepEqual(
			trace.filter(([event]) => event === "request").map(([, valid]) => valid),
			Array(posts).fill(true),
		);
		assert.equal(hellos, scenario.hello ?? scenario.rounds);
		let rounds = scenario.rounds;
		if (scenario.mode !== "SIGKILL") {
			const facts = JSON.parse(readFileSync(exitFile, "utf8"));
			assert.equal(facts.pid, pid);
			assert.equal(facts.code, scenario.code);
			assert.equal(facts.posts, posts);
			if (scenario.virtualMs !== undefined) assert.equal(facts.monotonic, scenario.virtualMs);
			if (scenario.waits?.length === 2 && !scenario.clock) assert.ok(facts.monotonic >= 300_000);
			if (scenario.mode !== "pipe" && scenario.mode !== "parent") {
				const report = `dle-heartbeat: ${scenario.result} (rounds=${scenario.rounds})\n`;
				assert.equal(stdout, report);
				rounds = Number(/rounds=(\d+)/.exec(stdout)?.[1]);
			}
		}
		assert.equal(stderr, "");
		assert.ok(!stdout.includes(fakeUrl) && !stderr.includes(fakeUrl));
		if (scenario.rounds > 0) assert.ok(timers.some((ms) => ms === ipcMs));
		assert.equal(timers.filter((ms) => ms === httpMs).length, posts);

		const recorded = path.join(dir, "result.json");
		const result = {
			trial: path.basename(dir),
			elapsedMs: performance.now() - started,
			code: scenario.mode === "SIGKILL" ? null : scenario.code,
			rounds,
			posts,
			remainingPids: running(pid) ? [pid] : [],
			connections: connections.size,
		};
		writeFileSync(recorded, JSON.stringify(result));
		const raw = readFileSync(recorded, "utf8");
		assert.ok(raw.length > 0 && !raw.includes(fakeUrl));
		assert.deepEqual(JSON.parse(raw), result);
	} finally {
		for (const client of connections) client.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
		assert.ok(!existsSync(dir));
	}
}

const sent = { code: 0, result: "sent", rounds: 1, posts: 1 };
const noSocket = { code: 3, result: "socket-unavailable", rounds: 1, posts: 0 };
const pingFailed = { code: 4, result: "ping-failed", rounds: 1, posts: 1 };
const configError = { code: 2, result: "configuration-error", rounds: 0, posts: 0 };
const interrupted = { code: 143, result: "interrupted", rounds: 1, posts: 0 };
const good: Reply = [200, "OK"];
const unavailable: Reply = [503, ""];
const scenarios: Record<string, Scenario> = {
	"T1 分割した welcome": sent,
	"T1 起動直後の IPC 拒否と一時的な HTTP 失敗から復帰": {
		...sent,
		ipc: "late",
		rounds: 3,
		hello: 2,
		posts: 2,
		waits: retryMs,
		replies: [unavailable, good],
	},
	"T1 ソケット不在": { ...noSocket, ipc: "absent", rounds: 3, hello: 0, waits: retryMs },
	"T1 ソケット接続拒否": { ...noSocket, ipc: "refused", rounds: 3, hello: 0, waits: retryMs },
	"T1 EOF": { ...noSocket, ipc: "eof", rounds: 3, waits: retryMs },
	"T1 無応答": { ...noSocket, ipc: "silent", rounds: 3, waits: retryMs },
	"T1 不正な JSON": { ...noSocket, ipc: ["{"] },
	"T1 過大行": { ...noSocket, ipc: [" ".repeat(4097)] },
	"T1 role 不一致": { ...noSocket, ipc: [welcome.replace("cli", "worker")] },
	"T1 permissionRelay 欠落": { ...noSocket, ipc: ['{"type":"welcome","role":"cli"}'] },
	"T1 プロトコルエラー": { ...noSocket, ipc: ['{"type":"error","message":"protocol mismatch"}'] },
	"T2 credential 不在": { ...configError, credential: null },
	"T2 引数の欠落": { ...configError, args: [] },
	"T2 相対パス": { ...configError, args: ["ipc.sock"] },
	"T2 余分な引数": { ...configError, args: ["/tmp/unused-105", "extra"] },
	"T2 バイト長が上限を超えるソケット": { ...configError, args: [`/${"あ".repeat(36)}`] },
	"T2 応答末尾の改行を拒否": { ...pingFailed, replies: [[200, "OK\n"]] },
	"T2 応答先頭の BOM を拒否": { ...pingFailed, replies: [[200, "\uFEFFOK"]] },
	"T2 応答の上限を越える": { ...pingFailed, replies: [[200, "O".repeat(65)]] },
	"T2 HTTP 200 の check not found": { ...pingFailed, replies: [[200, "OK (not found)"]] },
	"T2 HTTP 404": { ...pingFailed, replies: [[404, "OK"]] },
	"T2 HTTP 201": { ...pingFailed, replies: [[201, "OK"]] },
	"T2 HTTP 200 の rate limited": {
		...sent,
		rounds: 2,
		posts: 2,
		waits: [retryMs[0]],
		replies: [[200, "OK (rate limited)"], good],
	},
	"T2 HTTP 429": { ...sent, rounds: 2, posts: 2, waits: [retryMs[0]], replies: [[429, ""], good] },
	"T2 リダイレクト拒否": { ...sent, rounds: 2, posts: 2, waits: [retryMs[0]], replies: ["redirect", good] },
	"T2 本文途中の中断": { ...sent, rounds: 2, posts: 2, waits: [retryMs[0]], replies: ["body-error", good] },
	"T2 本文末尾までのタイムアウト": {
		...sent,
		rounds: 2,
		posts: 2,
		waits: [retryMs[0]],
		replies: ["body-timeout", good],
	},
	"T2 3 ラウンドで停止し例外を伏せる": {
		...pingFailed,
		rounds: 3,
		posts: 3,
		waits: retryMs,
		replies: ["error", unavailable, "timeout"],
	},
	"T2 2 種類の失敗後に回復": { ...sent, rounds: 3, posts: 3, waits: retryMs, replies: [unavailable, "timeout", good] },
	"T2 送信後に engine が停止したら次の POST は発行しない": {
		...noSocket,
		ipc: "stops-after-welcome",
		rounds: 3,
		hello: 1,
		posts: 1,
		waits: retryMs,
		replies: [unavailable],
	},
	"T2 IPC 応答前の壁時計前進": { ...noSocket, clock: "ipc-forward" },
	"T2 待機中の壁時計前進": { ...pingFailed, clock: "wait-forward", waits: [retryMs[0]], replies: [unavailable] },
	"T2 壁時計が逆行しても単調時計の期限は有効": {
		...pingFailed,
		clock: "wait-backward",
		waits: [retryMs[0]],
		replies: [unavailable],
	},
	"T2 スリープ復帰後に再試行待ちの残りを打ち切る": {
		...pingFailed,
		clock: "sleep-during-wait",
		waits: [retryMs[0]],
		replies: [unavailable],
		virtualMs: 0,
	},
	"T2 再試行待ち中の TERM": {
		...interrupted,
		mode: "SIGTERM",
		waitSignal: true,
		posts: 1,
		replies: [unavailable],
		waits: [retryMs[0]],
	},
	"T2 各ラウンドがほぼ全時間を使っても総期限内に終わる": {
		...pingFailed,
		clock: "worst-case",
		rounds: 3,
		posts: 3,
		waits: retryMs,
		replies: ["timeout", "timeout", "timeout"],
		virtualMs: 3 * (ipcMs - 1 + httpMs) + retryMs[0] + retryMs[1],
	},
	"T5 Node の直接実行で HUP": { ...interrupted, code: 129, ipc: "silent", mode: "SIGHUP" },
	"T5 Node の直接実行で INT": { ...interrupted, code: 130, ipc: "silent", mode: "SIGINT" },
	"T5 Node の直接実行で TERM": { ...interrupted, ipc: "silent", mode: "SIGTERM" },
	"T5 プロセスグループへの INT": { ...interrupted, code: 130, ipc: "silent", mode: "group" },
	"T5 異常終了した親の子は期限で終わる": {
		...pingFailed,
		clock: "total-timeout",
		waits: [retryMs[0]],
		replies: [unavailable],
		mode: "parent",
	},
	"T5 標準出力パイプの読み手が閉じても終端する": { ...sent, mode: "pipe" },
	"T5 SIGKILL でもソケット接続が閉じる": { ...interrupted, ipc: "silent", mode: "SIGKILL" },
};
for (const phase of ["初回", "定期"]) {
	for (const reply of [unavailable, "timeout"] as const) {
		scenarios[`T2 ${phase}の失敗から成功 ${reply}`] = {
			...sent,
			rounds: 2,
			posts: 2,
			waits: [retryMs[0]],
			replies: [reply, good],
		};
	}
}
for (const [name, credential] of Object.entries({
	http: fakeUrl.replace("https:", "http:"),
	host: fakeUrl.replace("hc-ping.com", "example.invalid"),
	"hostname suffix": fakeUrl.replace("hc-ping.com", "hc-ping.com.example.invalid"),
	userinfo: fakeUrl.replace("hc-ping.com", "x@hc-ping.com"),
	"explicit port": fakeUrl.replace("hc-ping.com", "hc-ping.com:443"),
	path: `${fakeUrl}/fail`,
	query: `${fakeUrl}?test=1`,
	fragment: `${fakeUrl}#test`,
	"multi-line": `${fakeUrl}\n\n`,
	oversized: fakeUrl.padEnd(257),
	uuid: fakeUrl.slice(0, -1),
})) {
	scenarios[`T2 不正な credential ${name}`] = { ...configError, credential };
}

for (const [name, scenario] of Object.entries(scenarios)) {
	test(`${name} を独立した環境で3回`, async () => {
		for (let i = 0; i < 3; i++) await trial(scenario);
	});
}

const unitDir = path.join(root, "templates/systemd");
const service = "dle-healthy-ping.service";
const timer = "dle-healthy-ping.timer";
const recoverService = "dle-user-recover@.service";
const recoverTimer = "dle-user-recover@.timer";
const unit = (name: string) => readFileSync(path.join(unitDir, name), "utf8");

function settings(source: string, section: string) {
	assert.ok(source.includes(`[${section}]`));
	const lines = source.split(`[${section}]\n`)[1]?.split("\n[")[0]?.trim().split("\n") ?? [];
	return Object.fromEntries(
		lines
			.filter((line) => line.includes("="))
			.map((line) => {
				const i = line.indexOf("=");
				return [line.slice(0, i), line.slice(i + 1)];
			}),
	);
}

test("T3 user/system unit を静的に検証し、各設定値と UTC の発火時刻を照合する", () => {
	const expectedTimer = { AccuracySec: "30s", WakeSystem: "no" };
	assert.deepEqual(settings(unit(timer), "Timer"), {
		...expectedTimer,
		OnActiveSec: "1min",
		OnCalendar: "*-*-* *:00,30:00 UTC",
		Persistent: "no",
	});
	assert.deepEqual(settings(unit(recoverTimer), "Timer"), {
		...expectedTimer,
		OnActiveSec: "50min",
		OnUnitActiveSec: "50min",
	});
	for (const name of [timer, recoverTimer])
		assert.deepEqual(settings(unit(name), "Install"), { WantedBy: "timers.target" });

	const expectedService = { Type: "oneshot", KillMode: "control-group" };
	const template = unit(`${service}.in`);
	assert.deepEqual(settings(template, "Service"), {
		...expectedService,
		ExecStart: '"@DLE_NODE@" "@DLE_HEARTBEAT@" "@DLE_SOCKET@"',
		LoadCredential: "ping-url:%h/.config/dle-health/ping-url",
		TimeoutStartSec: "6min",
		TimeoutStopSec: "5s",
		UnsetEnvironment: "NODE_DEBUG NODE_OPTIONS NODE_TLS_REJECT_UNAUTHORIZED",
	});
	assert.deepEqual(settings(unit(recoverService), "Service"), {
		...expectedService,
		ExecStart: "/usr/bin/systemctl start user@%i.service",
		TimeoutStartSec: "30s",
	});
	for (const source of [template, unit(timer), unit(recoverService), unit(recoverTimer)]) {
		assert.doesNotMatch(source, /^(PartOf|Requires|Wants|BindsTo|Requisite|Upholds|Also)=|dle\.service/m);
	}

	const dir = mkdtempSync("/tmp/dle105-units-");
	try {
		const runtime = path.join(dir, "run");
		mkdirSync(runtime, { mode: 0o700 });
		const rendered = template
			.replace("@DLE_NODE@", process.execPath)
			.replace("@DLE_HEARTBEAT@", entry)
			.replace("@DLE_SOCKET@", path.join(dir, "fixture.sock"));
		assert.doesNotMatch(rendered, /@DLE_/);
		for (const [name, contents] of [
			[service, rendered],
			[timer, unit(timer)],
			[recoverService, unit(recoverService)],
			[recoverTimer, unit(recoverTimer)],
		] as const) {
			const file = path.join(dir, name);
			writeFileSync(file, contents);
			assert.equal(readFileSync(file, "utf8"), contents);
		}
		const env = { ...process.env, XDG_RUNTIME_DIR: runtime, SYSTEMD_UNIT_PATH: `${dir}:`, TZ: "UTC", LC_ALL: "C" };
		delete (env as NodeJS.ProcessEnv).DBUS_SESSION_BUS_ADDRESS;
		for (const names of [
			["--user", service, timer],
			[recoverService, recoverTimer],
		]) {
			const scope = names[0] === "--user" ? ["--user"] : [];
			const files = names.filter((name) => name !== "--user").map((name) => path.join(dir, name));
			const verify = spawnSync("systemd-analyze", [...scope, "--man=no", "verify", ...files], {
				env,
				encoding: "utf8",
			});
			assert.equal(verify.status, 0, verify.error?.message ?? verify.stderr);
			assert.equal(verify.stderr, "");
		}
		const calendar = spawnSync(
			"systemd-analyze",
			["calendar", "--base-time=2026-12-06 00:01:00 UTC", "--iterations=3", "*-*-* *:00,30:00 UTC"],
			{ env, encoding: "utf8" },
		);
		assert.equal(calendar.status, 0, calendar.error?.message ?? calendar.stderr);
		assert.deepEqual(
			[...calendar.stdout.matchAll(/(?:Next elapse|Iter(?:ation|\.)\s+#[23]):.* (\d\d:\d\d:\d\d) UTC/g)].map(
				(match) => match[1],
			),
			["00:30:00", "01:00:00", "01:30:00"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		assert.ok(!existsSync(dir));
	}
});

test("T3 固定の通知内容、クラウド設定と秒数の比較", () => {
	const guide = readFileSync(path.join(root, "docs/engine-availability.md"), "utf8");
	for (const token of [
		"DLE 監視",
		"Period **30分**",
		"Grace Time **55分**",
		"Only POST",
		"本文フィルターなし",
		"Ignore the ping, stay in the paused state",
		"wait=true",
		"明示 Resume",
	]) {
		assert.ok(guide.includes(token), token);
	}
	assert.ok(guide.includes('<a id="recovery"></a>'));
	const notifications = [...guide.matchAll(/(Down|Up)\n\n```json\n([^\n]*)\n```/g)];
	assert.deepEqual(
		notifications.map((match) => match[1]),
		["Down", "Up"],
	);
	for (const [, , json] of notifications) {
		const payload = JSON.parse(json ?? "");
		assert.deepEqual(Object.keys(payload).sort(), ["allowed_mentions", "content"]);
		assert.deepEqual(payload.allowed_mentions, { parse: [] });
		assert.doesNotMatch(payload.content, /https?:|[0-9]{4,}|jonnity|\$[{(]|%\w/i);
	}
	const down = JSON.parse(notifications[0]?.[2] ?? "").content;
	const controls = [
		"wsl.exe --list --verbose",
		"id -u",
		"systemctl status user@<UID>.service",
		"systemctl --user status dle.service",
		"次回起動",
		"送信ユニット",
		"engine の復旧",
	];
	let offset = 0;
	for (const control of controls) {
		const position = down.indexOf(control, offset);
		assert.ok(position >= offset, control);
		offset = position + control.length;
	}
	assert.equal(JSON.parse(notifications[1]?.[2] ?? "").content, "DLE の正常合図を再び受信しました。");

	const roundSeconds = (3 * (ipcMs + httpMs) + retryMs.reduce<number>((sum, wait) => sum + wait, 0)) / 1000;
	const runSeconds = totalMs / 1000;
	const period = 30 * 60;
	const precision = 30;
	const downAfter = period + 55 * 60;
	const normal = period + precision + runSeconds;
	const afterSleep = normal + 45 * 60 + precision;
	assert.equal(roundSeconds, 333);
	assert.equal(runSeconds, 345);
	assert.ok(roundSeconds < runSeconds && runSeconds < 360);
	assert.equal(normal, 36 * 60 + 15);
	assert.equal(downAfter, 85 * 60);
	assert.ok(normal < downAfter && downAfter < 90 * 60);
	assert.equal(afterSleep, 81 * 60 + 45);
	assert.ok(afterSleep < downAfter);
});

test("T4 system 側の復帰コマンドは指定 UID への start 一つ", () => {
	const start = settings(unit(recoverService), "Service").ExecStart?.replace("%i", "1001");
	assert.deepEqual(start?.split(" "), ["/usr/bin/systemctl", "start", "user@1001.service"]);
});

const availabilityGuide = readFileSync(path.join(root, "docs/engine-availability.md"), "utf8");
const bashFence = /^([ ]*)```bash\n([\s\S]*?)^\1```$/gm;
const guideBashBlocks = [...availabilityGuide.matchAll(bashFence)].map(([, indent = "", source = ""]) =>
	source
		.split("\n")
		.map((line) => line.slice(indent.length))
		.join("\n"),
);

test("運用ガイドの Bash ブロックは単独で構文検査できる", () => {
	assert.ok(guideBashBlocks.length > 0);
	for (const block of guideBashBlocks) {
		const syntax = spawnSync("bash", ["--noprofile", "--norc", "-n"], {
			input: block,
			env: {},
			encoding: "utf8",
		});
		assert.equal(syntax.status, 0, syntax.stderr);
	}
});

test("運用ガイドの UID を使う全ブロックは新しいシェルで対象を照合してから進む", () => {
	const uidReference = /\$\{recovery_uid\}/;
	const uidBlocks = guideBashBlocks.filter((block) => uidReference.test(block));
	assert.ok(uidBlocks.length >= 6);
	assert.doesNotMatch(availabilityGuide.replace(bashFence, ""), uidReference);
	for (const block of uidBlocks) {
		const lines = block.split("\n");
		assert.deepEqual(lines.slice(0, 3), ["(", "  set -euo pipefail", "  recovery_uid=$(id -u)"]);
		const endOfCheck = lines.findIndex((line) => line.startsWith("  printf 'OK UID="));
		assert.ok(endOfCheck >= 3 && endOfCheck <= 6);
		const prefix = `${lines.slice(0, endOfCheck + 1).join("\n")}\n)\n`;
		assert.doesNotMatch(prefix, /\b(?:sudo|systemctl|loginctl|kill)\b/);
		for (const [uid, recordedUid, success] of [
			["1001", "1001", true],
			["0", "0", false],
			["invalid", "invalid", false],
			["1002", "1001", !prefix.includes("expected_uid")],
		] as const) {
			const run = spawnSync("bash", ["--noprofile", "--norc", "-c", `id() { printf '%s\\n' "${uid}"; }\n${prefix}`], {
				input: `${recordedUid}\n`,
				env: {},
				encoding: "utf8",
			});
			assert.equal(run.status, success ? 0 : 1, run.stderr);
			assert.equal(run.stdout, success ? `OK UID=${uid}\n` : "");
		}
	}
});

test("運用ガイドの配備元照合は SHA、ファイル、差分がすべて一致したときだけ OK を表示する", () => {
	const block = guideBashBlocks.find((source) => source.includes("cat-file -e"));
	assert.ok(block);
	const dir = mkdtempSync("/tmp/dle105-source-");
	try {
		const sha = "a".repeat(40);
		const templates = path.join(dir, "templates/systemd");
		mkdirSync(templates, { recursive: true });
		mkdirSync(path.join(dir, "src"));
		writeFileSync(path.join(dir, "src/engine-heartbeat.ts"), "fixture\n");
		for (const name of [`${service}.in`, timer, recoverService, recoverTimer]) {
			writeFileSync(path.join(templates, name), unit(name));
		}
		const fakeGit = `
git() {
  [[ "$1" == -C && "$2" == "$PWD" ]] || return 2
  case "$3 $4" in
    'rev-parse --show-toplevel') printf '%s\\n' "$PWD" ;;
    'rev-parse HEAD') printf '%s\\n' "$fixture_sha" ;;
    'cat-file -e') [[ "$fixture_missing" != "$5" && -f "\${5#HEAD:}" ]] ;;
    'diff --quiet') [[ "$fixture_dirty" == no ]] ;;
    *) return 2 ;;
  esac
}
`;
		const run = (expectedSha: string, missing = "", dirty = "no") =>
			spawnSync("bash", ["--noprofile", "--norc", "-c", `${fakeGit}\n${block}`], {
				cwd: dir,
				input: `${expectedSha}\n`,
				env: { fixture_sha: sha, fixture_missing: missing, fixture_dirty: dirty },
				encoding: "utf8",
			});
		const matching = run(sha);
		assert.equal(matching.status, 0, matching.stderr);
		assert.equal(matching.stdout, `OK checkout=${dir} HEAD=${sha}\n`);
		for (const result of [run("b".repeat(40)), run(sha, "HEAD:src/engine-heartbeat.ts"), run(sha, "", "yes")]) {
			assert.equal(result.status, 1, result.stderr);
			assert.equal(result.stdout, "");
		}
		writeFileSync(path.join(templates, timer), "");
		const empty = run(sha);
		assert.equal(empty.status, 1, empty.stderr);
		assert.equal(empty.stdout, "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("運用ガイドのユーザー unit 照合は新しいシェルで配備内容と symlink を検査する", () => {
	const block = guideBashBlocks.find((source) => source.includes("printf 'OK user unit\\n'"));
	assert.ok(block);
	const home = mkdtempSync("/tmp/dle105-record-");
	try {
		const record = path.join(home, ".local/state/dle-health/verify.fixture");
		const installed = path.join(home, ".config/systemd/user");
		const wants = path.join(installed, "timers.target.wants");
		mkdirSync(record, { recursive: true });
		mkdirSync(wants, { recursive: true });
		writeFileSync(path.join(record, "before.txt"), "before\n");
		for (const name of [service, timer]) {
			const contents = unit(name === service ? `${service}.in` : timer);
			writeFileSync(path.join(record, name), contents);
			writeFileSync(path.join(installed, name), contents);
		}
		const timerLink = path.join(wants, timer);
		symlinkSync(`../${timer}`, timerLink);
		const run = () =>
			spawnSync("bash", ["--noprofile", "--norc", "-c", block], {
				input: `${record}\n`,
				env: { HOME: home },
				encoding: "utf8",
			});
		const matching = run();
		assert.equal(matching.status, 0, matching.stderr);
		assert.match(matching.stdout, /^OK user unit$/m);
		rmSync(timerLink);
		symlinkSync(`../${service}`, timerLink);
		const wrongTarget = run();
		assert.equal(wrongTarget.status, 1, wrongTarget.stderr);
		assert.doesNotMatch(wrongTarget.stdout, /^OK /m);
		rmSync(timerLink);
		symlinkSync(`../${timer}`, timerLink);
		writeFileSync(path.join(installed, service), "different\n");
		const wrongContents = run();
		assert.equal(wrongContents.status, 1, wrongContents.stderr);
		assert.doesNotMatch(wrongContents.stdout, /^OK /m);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
