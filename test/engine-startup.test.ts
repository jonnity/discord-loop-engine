import "./isolate.ts";
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { observeInstance } from "../src/engine-instance.ts";
import { probe } from "../src/engine-probe.ts";
import { Rest } from "../src/rest.ts";

const repo = path.resolve(import.meta.dirname, "..");
const bin = path.join(repo, "bin/dle");
const trials = 3;
const stat = (file: string) => lstatSync(file, { bigint: true });
const identity = (file: string) => {
	const { dev, ino, mode } = stat(file);
	return { dev, ino, mode };
};

async function until<T>(read: () => T | Promise<T>, timeout = 8_000): Promise<Exclude<T, false | null | undefined>> {
	const end = performance.now() + timeout;
	do {
		const value = await read();
		if (value) return value as Exclude<T, false | null | undefined>;
		await delay(25);
	} while (performance.now() < end);
	throw new Error("試験の待機期限を超えました");
}

function sandbox(t: TestContext) {
	const dir = mkdtempSync("/tmp/dle107-");
	const socket = path.join(dir, "engine.sock");
	const pidFile = path.join(dir, "engine.pid");
	const marker = path.join(dir, "gateway");
	const systemLog = path.join(dir, "systemctl.log");
	const tmuxLog = path.join(dir, "tmux.log");
	const tmuxSocket = path.join(dir, "tmux.sock");
	const preload = path.join(dir, "preload.mjs");
	const cwd = path.join(dir, "work dir");
	const childGroups = new Map<ChildProcess, string | undefined>();
	const ownedPanes = new Map<number, string>();
	mkdirSync(cwd);
	const config = (home: string, socketPath: string) =>
		writeFileSync(
			path.join(home, "config.json"),
			JSON.stringify({
				channelIds: ["123"],
				allowedUserIds: ["456"],
				tmuxSession: "test",
				socketPath,
				board: { enabled: false },
			}),
		);
	config(dir, socket);
	writeFileSync(
		preload,
		`
		import fs, { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { setTimeout } from "node:timers/promises";
		const deniedPid = Number(process.env.DLE_TEST_EPERM_PID);
		if (deniedPid > 0) {
			const proc = "/proc/" + deniedPid;
			const denied = (code) => Object.assign(new Error("fixture permission denied"), { code });
			const kill = process.kill;
			process.kill = (pid, signal) => {
				if (pid === deniedPid && signal === 0) throw denied("EPERM");
				return kill(pid, signal);
			};
			const readlink = fs.readlinkSync;
			fs.readlinkSync = (file, ...args) => {
				if (file === proc + "/exe") throw denied("EACCES");
				return readlink(file, ...args);
			};
			if (process.env.DLE_TEST_DENY_CMDLINE) {
				const open = fs.openSync;
				fs.openSync = (file, ...args) => {
					if (file === proc + "/cmdline") throw denied("EACCES");
					return open(file, ...args);
				};
			}
			syncBuiltinESMExports();
		}
		if (process.argv[1]?.endsWith("/cli.ts") && process.env.DLE_TEST_LAUNCH_GATE) {
			const gate = process.env.DLE_TEST_LAUNCH_GATE;
			appendFileSync(gate + ".waiting", process.pid + "\\n");
			while (!existsSync(gate)) await setTimeout(20);
		}
		if (process.argv[2] === "start" && process.argv[1]?.endsWith("/cli.ts")) {
			if (process.env.DLE_TEST_GATE) {
				appendFileSync(process.env.DLE_TEST_GATE + ".waiting", process.pid + "\\n");
				while (!existsSync(process.env.DLE_TEST_GATE)) await setTimeout(20);
			}
			if (process.env.DLE_TEST_SELF_PID) writeFileSync(process.env.DLE_TEST_SELF_PID, String(process.pid));
			globalThis.WebSocket = class {
				constructor() {
					appendFileSync(process.env.DLE_TEST_MARKER, process.pid + "\\n");
					if (process.env.DLE_TEST_PID_FAILURE) mkdirSync(process.env.DLE_TEST_PID_FAILURE);
					if (process.env.DLE_TEST_GATEWAY_FAILURE) throw new Error("fixture Gateway failure");
					if (process.env.DLE_TEST_PIPE) {
						const timer = globalThis.setInterval(() => {
							if (existsSync(process.env.DLE_TEST_PIPE)) console.error("fixture pipe write");
						}, 30);
						timer.unref();
					}
				}
				addEventListener() {}
				close() {}
			};
		}
	`,
	);
	const stub = path.join(dir, "systemctl");
	writeFileSync(
		stub,
		`#!/bin/bash
printf '%s\\n' "$*" >> "${systemLog}"
case "$*" in
  '--user is-active dle')
    case "$DLE_TEST_SERVICE" in
      active) echo active ;;
      slow) exec /bin/sleep 30 ;;
      bus) echo 'fixture bus unavailable' >&2; exit 1 ;;
      *) echo inactive; exit 3 ;;
    esac ;;
  '--user show dle -p ActiveState -p MainPID')
    if [[ -n "$DLE_TEST_SHOW_FAIL" ]]; then exit 1; fi
    echo ActiveState=active
    if [[ -n "$DLE_TEST_SELF_PID" ]]; then
      printf 'MainPID=%s\\n' "$(cat "$DLE_TEST_SELF_PID")"
    else
      printf 'MainPID=%s\\n' "${"$"}{DLE_TEST_MAIN_PID:-0}"
    fi ;;
  *) exit 98 ;;
esac
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		path.join(dir, "tmux"),
		`#!/bin/bash
printf '%s\\n' "$*" >> "${tmuxLog}"
unset TMUX
exec /usr/bin/tmux -S "${tmuxSocket}" -f /dev/null "$@"
`,
		{ mode: 0o700 },
	);
	const env = {
		...process.env,
		PATH: `${dir}:${process.env.PATH}`,
		DLE_HOME: dir,
		DLE_SOCKET: path.join(dir, "lower-priority.sock"),
		DISCORD_BOT_TOKEN: "test-only",
		DLE_TEST_MARKER: marker,
		NODE_OPTIONS: `${process.env.NODE_OPTIONS} --import=${pathToFileURL(preload)}`,
	};
	const run = (args: string[], extra: NodeJS.ProcessEnv = {}, file = bin) => {
		const child = spawn(file, args, {
			cwd,
			env: { ...env, ...extra },
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		childGroups.set(child, child.pid === undefined ? undefined : processInstance(child.pid));
		let out = "";
		let err = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>(
			(resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, signal) => resolve({ code, signal, out, err }));
			},
		);
		// npm の親だけが終了したときも、親の終了と継承されたパイプの close を区別する。
		const exit = new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
			child.once("error", () => resolve());
		});
		return { child, done, exit };
	};
	const tmux = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
		execFileSync(path.join(dir, "tmux"), args, {
			cwd,
			env: { ...env, ...extra },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 2_000,
		}).trim();
	const trackPanes = () => {
		try {
			for (const line of tmux(["list-panes", "-a", "-F", "#{pane_pid}"]).split("\n")) {
				const pid = Number(line);
				const instance = processInstance(pid);
				if (instance) ownedPanes.set(pid, instance);
			}
		} catch {}
	};
	t.after(async () => {
		if (existsSync(tmuxSocket)) {
			trackPanes();
			try {
				tmux(["kill-server"]);
			} catch {}
		}
		for (const [pid, instance] of ownedPanes) {
			if (processInstance(pid) === instance) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		}
		const fixtureProcesses = readdirSync("/proc")
			.map(Number)
			.filter(Number.isInteger)
			.map(processInfo)
			.filter((proc) => proc !== undefined);
		for (const [child, instance] of childGroups) {
			const { pid } = child;
			if (!pid) continue;
			const current = processInfo(pid);
			if (current && current.started !== instance) continue;
			for (const member of fixtureProcesses) {
				if (member.group !== pid || processInstance(member.pid) !== member.started) continue;
				try {
					if (readlinkSync(`/proc/${member.pid}/cwd`) === cwd) process.kill(member.pid, "SIGKILL");
				} catch {}
			}
		}
		await Promise.all(
			[...childGroups.keys()].map(async (child) => {
				if (!child.pid) return;
				await until(() => child.exitCode !== null || child.signalCode !== null, 2000);
			}),
		);
		rmSync(dir, { recursive: true, force: true });
	});
	const pids = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").map(Number) : []);
	const ready = (expected?: number) =>
		until(async () => {
			if (!existsSync(pidFile)) return false;
			const pid = Number(readFileSync(pidFile, "utf8"));
			if (pid <= 0 || (expected !== undefined && pid !== expected)) return false;
			if ((await probe(socket, cwd, AbortSignal.timeout(300))) !== "ok" || !existsSync(pidFile)) return false;
			return Number(readFileSync(pidFile, "utf8")) === pid && pid;
		});
	return { dir, socket, pidFile, cwd, systemLog, tmuxLog, env, run, tmux, config, pids, ready };
}

function processInstance(pid: number) {
	return processInfo(pid)?.started;
}

function processInfo(pid: number) {
	if (!Number.isInteger(pid) || pid < 1) return;
	try {
		const statLine = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = statLine.slice(statLine.lastIndexOf(")") + 2).split(" ");
		const started = fields[19];
		if (fields[0] !== "Z" && started) return { pid, started, group: Number(fields[2]) };
	} catch {}
}

async function serverAt(socket: string) {
	let accepted = 0;
	const server = net.createServer((peer) => {
		accepted++;
		peer.on("error", () => {});
		peer.end("owner");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socket, resolve);
	});
	return {
		count: () => accepted,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function receive(socket: string) {
	return new Promise<string>((resolve, reject) => {
		const peer = net.createConnection(socket);
		let data = "";
		peer.setTimeout(800, () => peer.destroy(new Error("fixture timeout")));
		peer.setEncoding("utf8");
		peer.on("data", (chunk) => {
			data += chunk;
		});
		peer.once("error", reject);
		peer.once("end", () => resolve(data));
	});
}

function directEngine(home: string, start = () => {}) {
	return new Engine({
		config: loadConfig(home),
		rest: new Rest({ token: "test-only" }),
		log: () => {},
		gatewayFactory: () => ({ start, stop() {}, connected: false, user: null }),
	});
}

test("T-PID 非正規の PID は kill に渡さない", async (t) => {
	const f = sandbox(t);
	const cases = ["0", "-1", "1.0", "+2", "4e2", "12 extra", "2147483648", "9007199254740993"];
	const kill = t.mock.method(process, "kill", () => {
		throw Object.assign(new Error("試験で PID の照会を拒否"), { code: "EPERM" });
	});
	try {
		for (const value of cases) {
			writeFileSync(f.pidFile, `${value}\n`);
			assert.equal((await observeInstance({ home: f.dir, socketPath: f.socket })).pid.state, "stale");
		}
		assert.equal(kill.mock.callCount(), 0);
	} finally {
		kill.mock.restore();
	}
});

test(
	"T-PID EPERM でも別コマンドを確認できれば start でき、cmdline を読めなければ PID ファイルを保持する",
	{ timeout: 12_000 },
	async (t) => {
		const f = sandbox(t);
		const other = f.run(["30"], {}, "/bin/sleep");
		const oldPid = other.child.pid;
		assert.ok(oldPid);
		const started = processInstance(oldPid);
		assert.ok(started);
		const contents = `${oldPid}\n`;
		writeFileSync(f.pidFile, contents);
		const before = identity(f.pidFile);
		const env = { DLE_TEST_EPERM_PID: String(oldPid) };
		for (const command of ["start", "up"]) {
			const refused = await f.run([command], { ...env, DLE_TEST_DENY_CMDLINE: "1" }).done;
			assert.equal(refused.code, 1);
			assert.match(refused.err, /PID 不明/);
			assert.ok(refused.err.includes(f.pidFile));
			assert.match(refused.err, /起動処理がないと確認できた場合に限り、PID ファイルを手動で削除/);
			assert.doesNotMatch(refused.err, /SIGTERM|\/bin\/sleep/);
			assert.deepEqual(identity(f.pidFile), before);
			assert.equal(readFileSync(f.pidFile, "utf8"), contents);
		}
		assert.equal(existsSync(f.socket), false);
		assert.equal(existsSync(f.tmuxLog), false);
		assert.deepEqual(f.pids(), []);

		const listener = await serverAt(f.socket);
		try {
			const refused = await f.run(["start"], env).done;
			assert.equal(refused.code, 1);
			assert.match(refused.err, /既存ソケットに接続/);
			assert.doesNotMatch(refused.err, /PID ファイルを手動で削除/);
			assert.deepEqual(identity(f.pidFile), before);
			assert.equal(await receive(f.socket), "owner");
		} finally {
			await listener.close();
		}

		const engine = f.run(["start"], env);
		const enginePid = engine.child.pid;
		assert.ok(enginePid);
		await Promise.race([
			f.ready(enginePid),
			engine.done.then(({ code, err }) => assert.fail(`起動前に終了しました (${code}): ${err}`)),
		]);
		assert.equal(readFileSync(f.pidFile, "utf8"), `${enginePid}\n`);
		assert.deepEqual(f.pids(), [enginePid]);
		assert.equal(processInstance(oldPid), started);
		engine.child.kill("SIGTERM");
		assert.equal((await engine.done).code, 0);
		assert.equal(existsSync(f.pidFile), false);
		assert.equal(existsSync(f.socket), false);
	},
);

test("T-SOCK パーミッション不足は応答なしと区別し、Linux の最大長の公開ソケットを利用できる", async (t) => {
	const f = sandbox(t);
	const max = path.join(f.dir, "s".repeat(107 - Buffer.byteLength(f.dir) - 1));
	f.config(f.dir, max);
	const owner = directEngine(f.dir);
	await owner.start();
	try {
		assert.equal(await probe(max, f.cwd, AbortSignal.timeout(500)), "ok");
		if (process.getuid?.() !== 0) {
			chmodSync(max, 0o000);
			const observation = await observeInstance({ home: f.dir, socketPath: max });
			assert.equal(observation.socket.state, "unknown");
			assert.match(JSON.stringify(observation.socket), /EACCES/);
			assert.ok(stat(max).isSocket());
		}
	} finally {
		await owner.stop();
	}
	assert.equal(existsSync(max), false);
});

test("T-OWN ロックの symlink と予約ディレクトリの未知のファイルを保存する", async (t) => {
	const f = sandbox(t);
	const sentinel = path.join(f.dir, "sentinel");
	const lock = path.join(f.dir, "engine.pid.lock");
	const privateDir = path.join(f.dir, ".engine.sock.dle-private");
	writeFileSync(sentinel, "untouched");
	symlinkSync(sentinel, lock);
	await assert.rejects(directEngine(f.dir).start(), /排他ファイルの種類/);
	assert.ok(stat(lock).isSymbolicLink());
	assert.equal(readFileSync(sentinel, "utf8"), "untouched");
	unlinkSync(lock);
	mkdirSync(privateDir, { mode: 0o700 });
	const unknown = path.join(privateDir, "other");
	writeFileSync(unknown, "untouched");
	await assert.rejects(directEngine(f.dir).start(), /未知のファイル/);
	assert.equal(readFileSync(unknown, "utf8"), "untouched");
	assert.equal(existsSync(f.socket), false);
	unlinkSync(unknown);
	const owner = directEngine(f.dir);
	await owner.start();
	await owner.stop();
	assert.equal(existsSync(privateDir), false);
});

test("T-SYSTEMD up は active の unit を照会し、MainPID の有無に関わらず tmux を呼ばない", async (t) => {
	for (const pid of ["12345", "0", "show failure"]) {
		await t.test(`MainPID ${pid}`, async (trial) => {
			const f = sandbox(trial);
			const result = await f.run(["up"], {
				DLE_TEST_SERVICE: "active",
				DLE_TEST_MAIN_PID: pid,
				DLE_TEST_SHOW_FAIL: pid === "show failure" ? "1" : "",
			}).done;
			assert.equal(result.code, 1);
			assert.match(result.err, /systemctl --user restart dle/);
			assert.match(result.err, pid === "12345" ? /PID 12345/ : /PID 不明/);
			assert.equal(existsSync(f.tmuxLog), false);
			assert.deepEqual(readFileSync(f.systemLog, "utf8").trim().split("\n"), [
				"--user is-active dle",
				"--user show dle -p ActiveState -p MainPID",
			]);
		});
	}
});

test("T-SYSTEMD 自 MainPID は起動でき、別の start は systemd の先行 PID を表示する", { timeout: 15_000 }, async (t) => {
	const f = sandbox(t);
	const owner = f.run(["start"], { DLE_TEST_SERVICE: "active", DLE_TEST_SELF_PID: path.join(f.dir, "mainpid") });
	const pid = await f.ready();
	assert.equal(pid, owner.child.pid);
	const result = await f.run(["start"], { DLE_TEST_SERVICE: "active", DLE_TEST_MAIN_PID: String(pid) }).done;
	assert.equal(result.code, 1);
	assert.match(result.err, new RegExp(`dle.service .*PID ${pid}`));
	assert.match(result.err, /systemctl --user restart dle/);
	assert.deepEqual(f.pids(), [pid]);
	assert.equal(existsSync(f.tmuxLog), false);
	owner.child.kill("SIGTERM");
	assert.equal((await owner.done).code, 0);
});

test("T-SYSTEMD bus 不通・期限超過・systemctl 不在でも接続できるソケットを保持する", { timeout: 10_000 }, async (t) => {
	const f = sandbox(t);
	const owner = await serverAt(f.socket);
	try {
		const before = identity(f.socket);
		const emptyPath = path.join(f.dir, "empty path");
		mkdirSync(emptyPath);
		for (const service of ["bus", "slow", "missing"]) {
			const env: NodeJS.ProcessEnv = { DLE_TEST_SERVICE: service };
			if (service === "missing") env.PATH = emptyPath;
			const result = await f.run([path.join(repo, "src/cli.ts"), "up"], env, process.execPath).done;
			assert.equal(result.code, 1);
			assert.match(result.err, /既存ソケットに接続/);
		}
		assert.deepEqual(identity(f.socket), before);
		assert.equal(await receive(f.socket), "owner");
		assert.equal(existsSync(f.tmuxLog), false);
		assert.deepEqual(f.pids(), []);
	} finally {
		await owner.close();
	}
});

for (let i = 1; i <= trials; i++) {
	test(`T-PID ${i} 待受のない bin/dle start の PID を検出して拒否する`, { timeout: 18_000 }, async (t) => {
		const f = sandbox(t);
		const gate = path.join(f.dir, "gate");
		const owner = f.run(["start"], { DLE_TEST_GATE: gate });
		const pid = owner.child.pid as number;
		await until(() => existsSync(`${gate}.waiting`));
		assert.ok(processInstance(pid));
		process.kill(pid, "SIGSTOP");
		writeFileSync(f.pidFile, `${pid}\n`);
		for (const command of ["start", "up"]) {
			const result = await f.run([command], { DISCORD_BOT_TOKEN: "" }).done;
			assert.equal(result.code, 1);
			assert.match(result.err, new RegExp(`PID ${pid}`));
			assert.match(result.err, /SIGTERM/);
		}
		const restricted = await f.run(["start"], { DLE_TEST_EPERM_PID: String(pid) }).done;
		assert.equal(restricted.code, 1);
		assert.match(restricted.err, /PID 不明/);
		assert.doesNotMatch(restricted.err, /SIGTERM|cli\.ts/);
		assert.equal(readFileSync(f.pidFile, "utf8"), `${pid}\n`);
		assert.equal(existsSync(f.socket), false);
		assert.deepEqual(f.pids(), []);
	});

	test(`T-SOCK ${i} welcome を返さない先行ソケットと不明な公開パスを保持する`, { timeout: 18_000 }, async (t) => {
		const f = sandbox(t);
		const owner = await serverAt(f.socket);
		try {
			const before = identity(f.socket);
			for (const command of ["start", "up"]) {
				const result = await f.run([command], { DISCORD_BOT_TOKEN: "" }).done;
				assert.equal(result.code, 1);
				assert.match(result.err, /PID 不明/);
				assert.match(result.err, /ソケット/);
			}
			assert.deepEqual(identity(f.socket), before);
			assert.equal(await receive(f.socket), "owner");
			assert.equal(owner.count(), 3);
			assert.deepEqual(f.pids(), []);
			assert.equal(existsSync(f.tmuxLog), false);
			assert.equal(existsSync(path.join(f.dir, "status.json")), false);
		} finally {
			await owner.close();
		}
		writeFileSync(f.socket, "other file");
		const result = await f.run(["start"], { DISCORD_BOT_TOKEN: "" }).done;
		assert.equal(result.code, 1);
		assert.match(result.err, /ソケット/);
		assert.equal(readFileSync(f.socket, "utf8"), "other file");
		unlinkSync(f.socket);
		symlinkSync(path.join(f.dir, "missing"), f.socket);
		assert.equal((await f.run(["start"]).done).code, 1);
		assert.ok(stat(f.socket).isSymbolicLink());
	});

	test(`T-OWN ${i} 差し替えた公開ソケットと PID は停止しても残る`, { timeout: 18_000 }, async (t) => {
		const f = sandbox(t);
		const engine = directEngine(f.dir);
		await engine.start({ publishPid: true });
		try {
			assert.equal(await probe(f.socket, f.cwd, AbortSignal.timeout(500)), "ok");
			const idle = net.createConnection(f.socket);
			await new Promise<void>((resolve, reject) => {
				idle.once("connect", resolve);
				idle.once("error", reject);
			});
			t.after(() => idle.destroy());
			assert.equal(stat(f.socket).mode & 0o777n, 0o600n);
			const duplicate = directEngine(f.dir);
			try {
				await assert.rejects(duplicate.start());
			} finally {
				await duplicate.stop();
			}
			assert.equal(await probe(f.socket, f.cwd, AbortSignal.timeout(500)), "ok");
			unlinkSync(f.socket);
			const next = await serverAt(f.socket);
			try {
				unlinkSync(f.pidFile);
				writeFileSync(f.pidFile, `${process.pid}\n`);
				const pidEntry = identity(f.pidFile);
				const before = identity(f.socket);
				assert.equal(await receive(f.socket), "owner");
				await engine.stop();
				assert.deepEqual(identity(f.socket), before);
				assert.equal(await receive(f.socket), "owner");
				assert.deepEqual(identity(f.pidFile), pidEntry);
				assert.equal(readFileSync(f.pidFile, "utf8"), `${process.pid}\n`);
			} finally {
				idle.destroy();
				await next.close();
			}
		} finally {
			await engine.stop();
		}
	});

	test(
		`T-OWN ${i} 未起動・公開競合・Gateway と PID 公開の失敗は所有物だけを回収する`,
		{ timeout: 15_000 },
		async (t) => {
			const f = sandbox(t);
			const privateDir = path.join(f.dir, ".engine.sock.dle-private");
			writeFileSync(f.socket, "別の所有者");
			await directEngine(f.dir).stop();
			assert.equal(readFileSync(f.socket, "utf8"), "別の所有者");
			unlinkSync(f.socket);

			const create = net.createServer;
			const createWithConflict = t.mock.method(net, "createServer", (...args: Parameters<typeof net.createServer>) => {
				writeFileSync(f.socket, "競合で出現したファイル");
				return create(...args);
			});
			try {
				await assert.rejects(directEngine(f.dir).start(), { code: "EEXIST" });
				assert.equal(readFileSync(f.socket, "utf8"), "競合で出現したファイル");
				assert.equal(existsSync(privateDir), false);
			} finally {
				createWithConflict.mock.restore();
				unlinkSync(f.socket);
			}
			const gatewayFailure = await f.run(["start"], { DLE_TEST_GATEWAY_FAILURE: "1" }).done;
			assert.equal(gatewayFailure.code, 1);
			assert.match(gatewayFailure.err, /fixture Gateway failure/);
			assert.equal(existsSync(f.socket), false);
			assert.equal(existsSync(f.pidFile), false);
			assert.equal(existsSync(privateDir), false);

			const pidFailure = await f.run(["start"], { DLE_TEST_PID_FAILURE: f.pidFile }).done;
			assert.equal(pidFailure.code, 1);
			assert.match(pidFailure.err, /起動中に PID ファイルが変更されました/);
			assert.equal(existsSync(f.socket), false);
			assert.equal(existsSync(privateDir), false);
			assert.ok(stat(f.pidFile).isDirectory());
			rmSync(f.pidFile, { recursive: true });
			const next = f.run(["start"]);
			assert.equal(await f.ready(), next.child.pid);
			next.child.kill("SIGTERM");
			assert.equal((await next.done).code, 0);
		},
	);

	test(`T-STALE ${i} SIGKILL 後のソケットと再利用された PID から起動できる`, { timeout: 18_000 }, async (t) => {
		const f = sandbox(t);
		const reused = f.run(["-e", "setInterval(() => {}, 1000)", "dle start"], {}, process.execPath);
		await until(() => processInstance(reused.child.pid as number));
		writeFileSync(f.pidFile, `${reused.child.pid}\n`);
		const first = f.run(["start"]);
		assert.equal(await f.ready(first.child.pid), first.child.pid);
		assert.match(readFileSync(f.pidFile, "utf8"), /^[1-9][0-9]*\n$/);
		assert.equal(stat(f.pidFile).size, BigInt(String(first.child.pid).length + 1));
		const before = identity(f.socket);
		assert.equal(before.mode & 0o777n, 0o600n);
		const held = path.join(f.dir, "first.sock");
		linkSync(f.socket, held);
		first.child.kill("SIGKILL");
		assert.equal((await first.done).signal, "SIGKILL");
		assert.deepEqual(identity(f.socket), before);
		const next = f.run(["start"]);
		assert.equal(await f.ready(next.child.pid), next.child.pid);
		assert.notEqual(stat(f.socket).ino, before.ino);
		assert.ok(processInstance(next.child.pid as number));
		assert.deepEqual(f.pids(), [first.child.pid, next.child.pid]);
		next.child.kill("SIGTERM");
		assert.equal((await next.done).code, 0);
		assert.equal(existsSync(f.socket), false);
		assert.equal(existsSync(f.pidFile), false);
		assert.equal(stat(path.join(f.dir, "engine.pid.lock")).size, 0n);
	});

	test(
		`T-RACE ${i} 同じ home または socket の同時 start は Gateway を一つだけ開始する`,
		{ timeout: 18_000 },
		async (t) => {
			for (const alias of ["both", "home", "socket"]) {
				await t.test(alias, async (trial) => {
					const f = sandbox(trial);
					const gate = path.join(f.dir, "gate");
					const other = path.join(f.dir, "other");
					mkdirSync(other);
					const secondHome = alias === "socket" ? other : f.dir;
					const secondSocket = alias === "home" ? path.join(other, "engine.sock") : f.socket;
					if (alias === "socket") f.config(other, secondSocket);
					// 共有 home では config の socketPath より、起動ごとの DLE_SOCKET に任せる。
					if (alias === "home")
						writeFileSync(
							path.join(f.dir, "config.json"),
							'{"channelIds":["123"],"allowedUserIds":["456"],"board":{"enabled":false}}',
						);
					const a = f.run(["start"], { DLE_TEST_GATE: gate, DLE_SOCKET: f.socket });
					const b = f.run(["start"], { DLE_TEST_GATE: gate, DLE_HOME: secondHome, DLE_SOCKET: secondSocket });
					await until(
						() =>
							existsSync(`${gate}.waiting`) && readFileSync(`${gate}.waiting`, "utf8").trim().split("\n").length === 2,
					);
					writeFileSync(gate, "");
					const loser = await Promise.race([a.done, b.done]);
					assert.equal(loser.code, 1, loser.err);
					const pid = await until(() => f.pids()[0]);
					const winner = a.child.pid === pid ? a : b;
					const winnerHome = winner === a ? f.dir : secondHome;
					const winnerSocket = winner === a ? f.socket : secondSocket;
					await until(
						async () =>
							existsSync(path.join(winnerHome, "engine.pid")) &&
							(await probe(winnerSocket, f.cwd, AbortSignal.timeout(300))) === "ok",
					);
					assert.deepEqual(f.pids(), [pid]);
					assert.equal(Number(readFileSync(path.join(winnerHome, "engine.pid"), "utf8")), pid);
					winner.child.kill("SIGTERM");
					assert.equal((await winner.done).code, 0);
				});
			}
		},
	);

	test(`T-RACE ${i} up/start と up/up は一つの Gateway と一つの起動成功に収束する`, { timeout: 20_000 }, async (t) => {
		for (const commands of [
			["up", "start"],
			["up", "up"],
		]) {
			await t.test(commands.join("/"), async (trial) => {
				const f = sandbox(trial);
				const gate = path.join(f.dir, "launcher-gate");
				f.tmux(["new-session", "-d", "-s", "test", "-n", "other", "/bin/sleep", "30"]);
				const launchers = commands.map((command) => f.run([command], { DLE_TEST_LAUNCH_GATE: gate }));
				await until(
					() =>
						existsSync(`${gate}.waiting`) && readFileSync(`${gate}.waiting`, "utf8").trim().split("\n").length === 2,
				);
				writeFileSync(gate, "");
				const pid = await f.ready();
				const results = await Promise.all(launchers.filter(({ child }) => child.pid !== pid).map(({ done }) => done));
				assert.deepEqual(f.pids(), [pid]);
				assert.equal(results.filter(({ code }) => code === 1).length, 1);
				assert.equal(results.filter(({ out }) => /起動しました/.test(out)).length, results.length - 1);
				assert.equal(await probe(f.socket, f.cwd, AbortSignal.timeout(500)), "ok");
				process.kill(pid, "SIGTERM");
				await until(() => !existsSync(f.socket) && !existsSync(f.pidFile));
			});
		}
	});

	test(`T-UP ${i} 専用 tmux の pane PID と welcome が揃ったときだけ成功する`, { timeout: 20_000 }, async (t) => {
		for (const existing of [false, true]) {
			await t.test(`existing=${existing}`, async (trial) => {
				const f = sandbox(trial);
				if (existing) {
					f.tmux(["new-session", "-d", "-s", "test", "-n", "other", "/bin/sleep", "30"], {
						DLE_HOME: "/unused-old-home",
						DLE_SOCKET: "/unused-old-socket",
					});
				}
				const linkedBin = path.join(f.cwd, "dle link");
				const checkout = path.join(f.dir, "checkout with space");
				mkdirSync(path.join(checkout, "bin"), { recursive: true });
				cpSync(bin, path.join(checkout, "bin/dle"));
				cpSync(path.join(repo, "src"), path.join(checkout, "src"), { recursive: true });
				cpSync(path.join(repo, "package.json"), path.join(checkout, "package.json"));
				symlinkSync(path.join(checkout, "bin/dle"), linkedBin);
				const result = await f.run(["up"], {}, linkedBin).done;
				assert.equal(result.code, 0, result.err);
				assert.match(result.out, /起動しました/);
				const pid = await f.ready();
				assert.equal(Number(f.tmux(["display-message", "-p", "-t", "test:engine", "#{pane_pid}"])), pid);
				assert.deepEqual(f.pids(), [pid]);
				const duplicate = await f.run(["start"]).done;
				assert.equal(duplicate.code, 1);
				assert.match(duplicate.err, /tmux/);
				assert.match(duplicate.err, new RegExp(`PID ${pid}`));
				process.kill(pid, "SIGTERM");
				await until(() => !existsSync(f.pidFile) && !existsSync(f.socket));
			});
		}
	});

	test(`T-UP ${i} ペインの子が失敗または起動途中なら成功を表示しない`, { timeout: 18_000 }, async (t) => {
		for (const slow of [false, true]) {
			await t.test(`deadline=${slow}`, async (trial) => {
				const f = sandbox(trial);
				const gate = path.join(f.dir, "pane-gate");
				f.tmux(
					["new-session", "-d", "-s", "test", "-n", "other", "/bin/sleep", "30"],
					slow ? { DLE_TEST_GATE: gate } : { DLE_TEST_GATEWAY_FAILURE: "1" },
				);
				const result = await f.run(["up"]).done;
				assert.equal(result.code, 1);
				assert.doesNotMatch(result.out, /起動しました/);
				assert.match(result.err, /起動結果を確認できません/);
				assert.equal(existsSync(f.pidFile), false);
				assert.equal(existsSync(f.socket), false);
				if (slow) {
					assert.deepEqual(f.pids(), []);
					assert.ok(Number(f.tmux(["display-message", "-p", "-t", "test:engine", "#{pane_pid}"])) > 0);
				} else {
					assert.equal(f.pids().length, 1);
				}
			});
		}
	});

	test(`T-SIGNAL ${i} npm run のプロセスグループと実パイプの中断で所有物を回収する`, { timeout: 25_000 }, async (t) => {
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "EPIPE", "parent SIGKILL"] as const) {
			await t.test(signal, async (trial) => {
				const f = sandbox(trial);
				const dotBin = path.join(f.cwd, "node_modules/.bin");
				mkdirSync(dotBin, { recursive: true });
				symlinkSync(bin, path.join(dotBin, "dle"));
				writeFileSync(path.join(f.cwd, "package.json"), '{"scripts":{"engine":"dle start"}}');
				const trigger = path.join(f.dir, "write-pipe");
				const runner = f.run(["run", "engine"], { DLE_TEST_PIPE: trigger }, "npm");
				const pid = await f.ready();
				const instance = processInstance(pid);
				if (signal === "parent SIGKILL") {
					runner.child.kill("SIGKILL");
					await runner.exit;
					assert.equal(runner.child.signalCode, "SIGKILL");
					assert.equal(processInstance(pid), instance);
					assert.equal(await probe(f.socket, f.cwd, AbortSignal.timeout(500)), "ok");
					assert.equal(readlinkSync(`/proc/${pid}/cwd`), f.cwd);
					process.kill(pid, "SIGTERM");
				} else if (signal === "EPIPE") {
					runner.child.stderr?.destroy();
					writeFileSync(trigger, "");
				} else {
					process.kill(-(runner.child.pid as number), signal);
				}
				await runner.exit;
				await until(() => !processInstance(pid) && !existsSync(f.socket) && !existsSync(f.pidFile));
				assert.deepEqual(f.pids(), [pid]);
			});
		}
	});

	test(`T-SIGNAL ${i} 起動前の systemctl 照会中に SIGHUP を受け付ける`, { timeout: 10_000 }, async (t) => {
		const f = sandbox(t);
		const starting = f.run(["start"], { DLE_TEST_SERVICE: "slow" });
		await until(() => existsSync(f.systemLog));
		starting.child.kill("SIGHUP");
		const result = await starting.done;
		assert.equal(result.code, 0, result.err);
		assert.match(result.err, /停止します/);
		assert.deepEqual(f.pids(), []);
		assert.equal(existsSync(f.socket), false);
		assert.equal(existsSync(f.pidFile), false);
		assert.equal(existsSync(path.join(f.dir, "engine.pid.lock")), false);
	});
}
