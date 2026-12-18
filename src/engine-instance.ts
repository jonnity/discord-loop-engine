import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import net, { type Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isObject } from "./harness-json.ts";

type FileIdentity = Pick<BigIntStats, "dev" | "ino">;
type PidObservation =
	| { state: "absent" }
	| { state: "stale"; entry: BigIntStats }
	| { state: "engine"; pid: number; startTime: bigint }
	| { state: "unknown"; reason: string };
type SocketObservation =
	| { state: "absent" }
	| { state: "stale"; entry: BigIntStats }
	| { state: "connected" }
	| { state: "unknown"; reason: string };
export type InstanceObservation = { pid: PidObservation; socket: SocketObservation };
type InstancePaths = { home: string; socketPath: string };

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const uid = BigInt(process.getuid?.() ?? -1);
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function errorCode(error: unknown) {
	return (error as NodeJS.ErrnoException).code;
}

export function parsePid(text: string) {
	const trimmed = text.trim();
	if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
	const pid = Number(trimmed);
	// kill(2) の引数は Linux の符号付き pid_t に収まる値に限る。
	return pid <= 0x7fffffff ? pid : null;
}

function entryAt(file: string) {
	return lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function sameFile(a: FileIdentity, b: FileIdentity | undefined) {
	return b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function samePidFile(a: BigIntStats | undefined, b: BigIntStats | undefined) {
	if (!a || !b) return a === b;
	return sameFile(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function smallFile(fd: number, limit: number) {
	const buffer = Buffer.alloc(limit + 1);
	let size = 0;
	while (size < buffer.length) {
		const count = readSync(fd, buffer, size, buffer.length - size, null);
		if (count === 0) return buffer.subarray(0, size);
		size += count;
	}
	return null;
}

function readPidEntry(file: string) {
	const entry = entryAt(file);
	if (!entry) return null;
	if (!entry.isFile()) throw new Error("PID ファイルの種類が不正です");
	const fd = openSync(file, constants.O_RDONLY | noFollow);
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !samePidFile(entry, opened)) throw new Error("PID ファイルが変更されました");
		const contents = smallFile(fd, 64);
		if (!samePidFile(entry, entryAt(file))) throw new Error("PID ファイルが変更されました");
		return { entry, pid: contents === null ? null : parsePid(contents.toString()) };
	} finally {
		closeSync(fd);
	}
}

export function readEnginePid(home: string) {
	try {
		return readPidEntry(path.join(home, "engine.pid"))?.pid ?? null;
	} catch {
		return null;
	}
}

function processStat(proc: string) {
	const stat = readFileSync(path.join(proc, "stat"), "utf8");
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const startTime = fields[19];
	if (!startTime || !/^\d+$/.test(startTime)) throw new Error("開始時刻を確認できません");
	return { startTime: BigInt(startTime), dead: fields[0] === "Z" || fields[0] === "X" };
}

function isDleCli(script: string) {
	if (script === cli) return true;
	const resolved = realpathSync(script);
	if (!resolved.endsWith("/src/cli.ts")) return false;
	const dir = path.dirname(path.dirname(resolved));
	const manifest = path.join(dir, "package.json");
	const entry = entryAt(manifest);
	if (!entry) return false;
	if (!entry.isFile()) throw new Error("CLI のパッケージを確認できません");
	const fd = openSync(manifest, constants.O_RDONLY | noFollow);
	try {
		const contents = fstatSync(fd).isFile() ? smallFile(fd, 32 * 1024) : null;
		if (!contents) throw new Error("CLI のパッケージを確認できません");
		const pkg: unknown = JSON.parse(contents.toString());
		return isObject(pkg) && pkg.name === "discord-loop-engine" && isObject(pkg.bin) && pkg.bin.dle === "bin/dle";
	} finally {
		closeSync(fd);
	}
}

function processArguments(proc: string) {
	const fd = openSync(path.join(proc, "cmdline"), constants.O_RDONLY);
	let raw: Buffer | null;
	try {
		raw = smallFile(fd, 128 * 1024);
	} finally {
		closeSync(fd);
	}
	if (!raw?.length || raw[0] === 0 || raw.at(-1) !== 0) throw new Error("起動引数を確認できません");
	return raw.toString().slice(0, -1).split("\0");
}

function processExecutable(proc: string) {
	try {
		return path.basename(readlinkSync(path.join(proc, "exe"))).replace(/ \(deleted\)$/, "");
	} catch (error) {
		const code = errorCode(error);
		if (code === "EACCES" || code === "EPERM") return null;
		throw error;
	}
}

function isEngineCommand(proc: string, signalDenied: boolean) {
	// kill の権限と procfs の読み取り権限は別々なので、EPERM のときも引数を確認する。
	const observedArgs = signalDenied ? processArguments(proc) : undefined;
	const executable = processExecutable(proc);
	if (executable !== null && executable !== "node" && executable !== "nodejs") return false;
	const argv = observedArgs ?? processArguments(proc);
	const hasStartArgs = argv.some((argument, i) => path.basename(argument) === "cli.ts" && argv[i + 1] === "start");
	if (executable === null && !hasStartArgs) return false;
	if (!/^node(js)?$/.test(path.basename(argv[0] ?? ""))) throw new Error("Node の起動引数を確認できません");
	if (!hasStartArgs) return false;
	let index = 1;
	while (argv[index]?.startsWith("-")) {
		const option = argv[index++];
		if (option === "--") break;
		if (/^(--(?:eval|print|run|check)(?:=|$)|-[epc])/.test(option ?? "")) return false;
		if (
			option === "--disable-warning=ExperimentalWarning" ||
			option === "--experimental-strip-types" ||
			option === "--no-warnings"
		)
			continue;
		throw new Error("Node の起動形式を確認できません");
	}
	const script = argv[index];
	if (!script || argv[index + 1] !== "start") return false;
	if (path.basename(script) !== "cli.ts") return false;
	const resolved = path.isAbsolute(script)
		? path.normalize(script)
		: path.resolve(readlinkSync(path.join(proc, "cwd")), script);
	if (!isDleCli(resolved)) return false;
	if (executable === null) throw new Error("Node の実行ファイルを確認できません");
	return true;
}

function observePid(home: string): PidObservation {
	try {
		const pidFile = path.join(home, "engine.pid");
		const file = readPidEntry(pidFile);
		if (!file) return { state: "absent" };
		const { pid, entry } = file;
		const stale = { state: "stale", entry } as const;
		if (pid === null) return stale;
		let signalDenied = false;
		try {
			process.kill(pid, 0);
		} catch (error) {
			const code = errorCode(error);
			if (code === "ESRCH") return stale;
			if (code !== "EPERM") throw error;
			signalDenied = true;
		}
		const proc = `/proc/${pid}`;
		const before = processStat(proc);
		if (before.dead) return stale;
		const engine = isEngineCommand(proc, signalDenied);
		const after = processStat(proc);
		if (before.startTime !== after.startTime || after.dead || !samePidFile(entry, entryAt(pidFile)))
			return { state: "unknown", reason: "PID のプロセスが観測中に変化しました" };
		return engine ? { state: "engine", pid, startTime: before.startTime } : stale;
	} catch {
		return { state: "unknown", reason: "PID ファイルまたはプロセスの状態を確認できません" };
	}
}

function validateSocketPath(socketPath: string) {
	if (!socketPath || socketPath.endsWith("/") || socketPath.includes("\0") || Buffer.byteLength(socketPath) > 107)
		throw new Error("engine のソケットパスが空か、Linux の Unix ソケットのパス制限を超えています");
}

function connect(socketPath: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = new net.Socket();
		const timer = setTimeout(() => finish("ETIMEDOUT"), 1000);
		const onConnect = () => finish("connected");
		const onError = (error: NodeJS.ErrnoException) => finish(error.code ?? "unknown");
		const onClose = () => finish("unknown");
		function finish(result: string) {
			clearTimeout(timer);
			socket.removeListener("connect", onConnect);
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
			socket.destroy();
			resolve(result);
		}
		socket.once("connect", onConnect);
		socket.once("error", onError);
		socket.once("close", onClose);
		try {
			socket.connect(socketPath);
		} catch (error) {
			finish(errorCode(error) ?? "unknown");
		}
	});
}

async function observeSocket(socketPath: string): Promise<SocketObservation> {
	try {
		validateSocketPath(socketPath);
		const entry = entryAt(socketPath);
		if (!entry) return { state: "absent" };
		if (!entry.isSocket()) return { state: "unknown", reason: "公開パスはソケットではありません" };
		const result = await connect(socketPath);
		if (result === "connected") return { state: "connected" };
		const after = entryAt(socketPath);
		if (result === "ECONNREFUSED" && sameFile(entry, after) && after?.isSocket() && after.uid === uid)
			return { state: "stale", entry: after };
		return { state: "unknown", reason: `公開ソケットの状態を確認できません（${result}）` };
	} catch {
		return { state: "unknown", reason: "公開ソケットを検査できません（パス、長さ、権限を確認してください）" };
	}
}

export async function observeInstance({ home, socketPath }: InstancePaths): Promise<InstanceObservation> {
	const socket = await observeSocket(socketPath);
	return { pid: observePid(home), socket };
}

export function unavailable({ pid, socket }: InstanceObservation) {
	return (
		pid.state === "engine" || pid.state === "unknown" || socket.state === "connected" || socket.state === "unknown"
	);
}

export class InstanceConflict extends Error {
	readonly observation: InstanceObservation;
	constructor(observation: InstanceObservation, locked = false) {
		const { pid, socket } = observation;
		const details = [
			pid.state === "engine" ? `PID ${pid.pid} が稼働中` : "PID 不明",
			pid.state === "unknown" ? pid.reason : "",
			socket.state === "connected" ? "既存ソケットに接続できました" : "",
			socket.state === "unknown" ? socket.reason : "",
			locked ? "同じ home またはソケットで別の engine が起動処理中か稼働中です" : "",
		].filter(Boolean);
		super(details.join("。"));
		this.observation = observation;
	}
}

function acquireLock(file: string) {
	const existing = entryAt(file);
	if (existing && !existing.isFile()) throw new Error("engine の排他ファイルの種類が不正です");
	const fd = openSync(file, constants.O_CREAT | constants.O_RDONLY | noFollow, 0o600);
	try {
		const entry = fstatSync(fd, { bigint: true });
		if (!entry.isFile() || entry.uid !== uid || (entry.mode & 0o7777n) !== 0o600n || !sameFile(entry, entryAt(file)))
			throw new Error("engine の排他ファイルの所有者・権限・種類が不正です");
		// 子と親は同じ open file description を共有する。flock が終了しても親の fd で排他を保持する。
		const result = spawnSync("flock", ["-n", "-E", "75", "3"], {
			stdio: ["ignore", "ignore", "ignore", fd],
			timeout: 2000,
			killSignal: "SIGKILL",
		});
		if (result.status === 75) {
			closeSync(fd);
			return null;
		}
		if (result.status !== 0 || result.error)
			throw new Error("engine の排他を取得できません（util-linux の flock とファイルシステムを確認してください）");
		if (!sameFile(entry, entryAt(file))) throw new Error("engine の排他ファイルが変更されました");
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

class PrivateSocket {
	readonly directory: string;
	readonly localPath: string;
	private fd: number;
	private entry: BigIntStats;

	constructor(socketPath: string) {
		this.directory = path.join(path.dirname(socketPath), `.${path.basename(socketPath)}.dle-private`);
		try {
			mkdirSync(this.directory, { mode: 0o700 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
		const fd = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
		try {
			const entry = fstatSync(fd, { bigint: true });
			if (entry.uid !== uid || (entry.mode & 0o7777n) !== 0o700n || !sameFile(entry, entryAt(this.directory)))
				throw new Error("engine の私有ソケットディレクトリの所有者・権限が不正です");
			const fdPath = `/proc/self/fd/${fd}`;
			const local = path.join(fdPath, "s");
			if (readdirSync(fdPath).some((name) => name !== "s"))
				throw new Error("engine の私有ソケットディレクトリに未知のファイルがあります");
			const stale = entryAt(local);
			if (stale) {
				if (!stale.isSocket() || stale.uid !== uid) throw new Error("私有ソケットの種類または所有者が不正です");
				unlinkSync(local);
			}
			this.fd = fd;
			this.entry = entry;
			this.localPath = local;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	close() {
		try {
			if (sameFile(this.entry, entryAt(this.directory))) rmdirSync(this.directory);
		} finally {
			closeSync(this.fd);
		}
	}
}

export class EngineInstance {
	private readonly paths: InstancePaths;
	private readonly probePath: string;
	private locks: number[] = [];
	private privateSocket?: PrivateSocket;
	private server?: net.Server;
	private sockets = new Set<Socket>();
	private publishedSocket?: BigIntStats;
	private publishedPid?: { entry: BigIntStats; fd: number };
	private previousPid?: BigIntStats;

	constructor({ home, socketPath }: InstancePaths) {
		validateSocketPath(socketPath);
		this.probePath = socketPath;
		mkdirSync(home, { recursive: true, mode: 0o700 });
		mkdirSync(path.dirname(socketPath), { recursive: true });
		const parent = realpathSync(path.dirname(socketPath));
		this.paths = { home: realpathSync(home), socketPath: path.join(parent, path.basename(socketPath)) };
	}

	private get pidFile() {
		return path.join(this.paths.home, "engine.pid");
	}

	async listen(onConnection: (socket: Socket) => void, signal: AbortSignal) {
		const { home, socketPath } = this.paths;
		const observe = { home, socketPath: this.probePath };
		for (const file of [path.join(home, "engine.pid.lock"), `${socketPath}.dle.lock`]) {
			const fd = acquireLock(file);
			if (fd === null) throw new InstanceConflict(await observeInstance(observe), true);
			this.locks.push(fd);
		}
		await this.reclaimStale(observe, signal);
		const privateSocket = new PrivateSocket(socketPath);
		this.privateSocket = privateSocket;
		const server = net.createServer((socket) => {
			this.sockets.add(socket);
			socket.once("close", () => this.sockets.delete(socket));
			onConnection(socket);
		});
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(privateSocket.localPath, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		signal.throwIfAborted();
		// 同じマシンの他ユーザーから注入されないよう、ソケットは本人だけが読み書きできるようにする
		chmodSync(privateSocket.localPath, 0o600);
		const entry = lstatSync(privateSocket.localPath, { bigint: true });
		linkSync(privateSocket.localPath, socketPath);
		this.publishedSocket = entry;
	}

	private async reclaimStale(observe: InstancePaths, signal: AbortSignal) {
		for (let attempt = 0; attempt < 2; attempt++) {
			const observation = await observeInstance(observe);
			signal.throwIfAborted();
			if (unavailable(observation)) throw new InstanceConflict(observation);
			const pidEntry = observation.pid.state === "stale" ? observation.pid.entry : undefined;
			if (!samePidFile(pidEntry, entryAt(this.pidFile))) continue;
			const current = entryAt(this.paths.socketPath);
			if (observation.socket.state === "stale") {
				if (!current?.isSocket() || current.uid !== uid || !sameFile(observation.socket.entry, current)) continue;
				unlinkSync(this.paths.socketPath);
			} else if (current) {
				continue;
			}
			this.previousPid = pidEntry;
			return;
		}
		throw new Error("起動前の確認中に PID ファイルまたは公開ソケットが変化しました");
	}

	publishPid() {
		const file = this.pidFile;
		const temporary = path.join(path.dirname(file), `.engine.pid-${randomUUID()}`);
		const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
		try {
			writeFileSync(fd, `${process.pid}\n`);
			const entry = fstatSync(fd, { bigint: true });
			const previous = entryAt(file);
			if (!samePidFile(this.previousPid, previous)) throw new Error("起動中に PID ファイルが変更されました");
			renameSync(temporary, file);
			this.publishedPid = { entry, fd };
		} catch (error) {
			closeSync(fd);
			unlinkSync(temporary);
			throw error;
		}
	}

	async close() {
		const errors: unknown[] = [];
		const clean = (fn: () => void) => {
			try {
				fn();
			} catch (error) {
				errors.push(error);
			}
		};
		clean(() => {
			const entry = this.publishedSocket;
			const privateSocket = this.privateSocket;
			if (!entry || !privateSocket || !sameFile(entry, entryAt(privateSocket.localPath))) return;
			const current = entryAt(this.paths.socketPath);
			if (current?.isSocket() && sameFile(entry, current)) unlinkSync(this.paths.socketPath);
		});
		for (const socket of this.sockets) socket.destroy();
		const server = this.server;
		if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		clean(() => this.privateSocket?.close());
		const pid = this.publishedPid;
		if (pid) {
			clean(() => {
				const current = readPidEntry(this.pidFile);
				if (current?.pid === process.pid && sameFile(pid.entry, current.entry)) unlinkSync(this.pidFile);
			});
			clean(() => closeSync(pid.fd));
		}
		for (const fd of this.locks.reverse()) clean(() => closeSync(fd));
		if (errors.length) throw new AggregateError(errors, "engine の所有ファイルを回収できませんでした");
	}
}
