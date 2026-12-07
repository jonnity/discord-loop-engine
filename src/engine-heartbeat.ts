import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { type ClientMessage, PROTOCOL_VERSION, send } from "./protocol.ts";

const IPC_TIMEOUT_MS = 3_000;
const HTTP_TIMEOUT_MS = 8_000;
const RUN_TIMEOUT_MS = 345_000;
const RETRY_DELAYS_MS = [120_000, 180_000];
const IPC_LINE_LIMIT = 4 * 1024;
const HTTP_BODY_LIMIT = 64;
const CREDENTIAL_LIMIT = 256;
const PING_URL = /^https:\/\/hc-ping\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Attempt = "ok" | "retry" | "reject";
type Result = "sent" | "configuration-error" | "socket-unavailable" | "ping-failed" | "interrupted";

const exitCodes = { sent: 0, "configuration-error": 2, "socket-unavailable": 3, "ping-failed": 4 };
const signalCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

function readCredential(directory: string): string {
	const fd = openSync(path.join(directory, "ping-url"), constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new Error();
		const bytes = Buffer.alloc(CREDENTIAL_LIMIT + 1);
		let size = 0;
		while (size < bytes.length) {
			const count = readSync(fd, bytes, size, bytes.length - size, null);
			if (count === 0) break;
			size += count;
		}
		if (size > CREDENTIAL_LIMIT) throw new Error();
		const url = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
			.decode(bytes.subarray(0, size))
			.replace(/\n$/, "");
		if (!PING_URL.test(url)) throw new Error();
		return url;
	} finally {
		closeSync(fd);
	}
}

function readConfiguration() {
	const [socketPath, ...extra] = process.argv.slice(2);
	const directory = process.env.CREDENTIALS_DIRECTORY;
	// Linux の sun_path は終端 NUL 込みで108バイト。切り詰められると別のソケットに接続し得る。
	if (
		!socketPath?.startsWith("/") ||
		socketPath.includes("\0") ||
		Buffer.byteLength(socketPath) > 107 ||
		extra.length
	) {
		throw new Error();
	}
	if (!directory || !path.isAbsolute(directory)) throw new Error();
	return { socketPath, url: readCredential(directory), cwd: process.cwd() };
}

function remainingTime(duration: number) {
	const monotonicEnd = performance.now() + duration;
	const wallEnd = Date.now() + duration;
	return () => Math.min(monotonicEnd - performance.now(), wallEnd - Date.now());
}

function isWelcome(line: Buffer): boolean {
	try {
		const msg: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line));
		return (
			typeof msg === "object" &&
			msg !== null &&
			"type" in msg &&
			msg.type === "welcome" &&
			"role" in msg &&
			msg.role === "cli" &&
			"permissionRelay" in msg &&
			typeof msg.permissionRelay === "boolean"
		);
	} catch {
		return false;
	}
}

function probe(socketPath: string, cwd: string, stop: AbortSignal): Promise<Attempt> {
	return new Promise((resolve) => {
		const socket = new Socket();
		const line = Buffer.alloc(IPC_LINE_LIMIT);
		const remaining = remainingTime(IPC_TIMEOUT_MS);
		let size = 0;
		const timer = setTimeout(() => finish("retry"), IPC_TIMEOUT_MS);

		const abort = () => finish("retry");
		function finish(result: Attempt) {
			clearTimeout(timer);
			stop.removeEventListener("abort", abort);
			socket.destroy();
			resolve(result);
		}

		socket.once("error", abort);
		socket.once("close", abort);
		socket.once("connect", () => {
			if (stop.aborted || remaining() <= 0) {
				finish("retry");
				return;
			}
			const hello: ClientMessage = { type: "hello", protocol: PROTOCOL_VERSION, role: "cli", pid: process.pid, cwd };
			send(socket, hello);
		});
		socket.on("data", (chunk: Buffer) => {
			if (stop.aborted || remaining() <= 0) {
				finish("retry");
				return;
			}
			const newline = chunk.indexOf(10);
			const length = newline < 0 ? chunk.length : newline;
			if (size + length > line.length) {
				finish("reject");
				return;
			}
			chunk.copy(line, size, 0, length);
			size += length;
			if (newline >= 0) finish(isWelcome(line.subarray(0, size)) ? "ok" : "reject");
		});
		stop.addEventListener("abort", abort, { once: true });
		socket.connect(socketPath);
	});
}

async function ping(url: string, stop: AbortSignal): Promise<Attempt> {
	const controller = new AbortController();
	const signal = AbortSignal.any([stop, controller.signal]);
	const remaining = remainingTime(HTTP_TIMEOUT_MS);
	const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
	try {
		const response = await fetch(url, { method: "POST", redirect: "error", signal });
		if (response.status !== 200 || !response.body) {
			void response.body?.cancel().catch(() => {});
			const { status } = response;
			return status === 429 || (status >= 500 && status < 600) ? "retry" : "reject";
		}
		const reader = response.body.getReader();
		const body = Buffer.alloc(HTTP_BODY_LIMIT);
		let size = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (signal.aborted || remaining() <= 0) return "retry";
				if (done) break;
				if (size + value.byteLength > body.length) return "reject";
				body.set(value, size);
				size += value.byteLength;
			}
		} finally {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
		const bytes = body.subarray(0, size);
		if (bytes.equals(Buffer.from("OK"))) return "ok";
		return bytes.equals(Buffer.from("OK (rate limited)")) ? "retry" : "reject";
	} catch {
		return "retry";
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

function wait(delay: number, stop: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(finish, delay);
		function finish() {
			clearTimeout(timer);
			stop.removeEventListener("abort", finish);
			resolve();
		}
		stop.addEventListener("abort", finish, { once: true });
	});
}

async function run() {
	const lifetime = new AbortController();
	let signalCode = 0;
	for (const [name, code] of Object.entries(signalCodes)) {
		process.on(name, () => {
			if (signalCode === 0) {
				signalCode = code;
				lifetime.abort();
			}
		});
	}

	let result: Result = "configuration-error";
	let rounds = 0;
	const remaining = remainingTime(RUN_TIMEOUT_MS);
	const expire = () => lifetime.abort();
	const timeout = setTimeout(expire, RUN_TIMEOUT_MS);
	// 単調時計のタイマーはサスペンド中に止まる。長い再試行待ちの途中でも、復帰後は壁時計の期限を確認する。
	const wallCheck = setInterval(() => {
		if (remaining() <= 0) expire();
	}, 1_000).unref();
	const stopped = () => lifetime.signal.aborted || remaining() <= 0;

	try {
		const { socketPath, url, cwd } = readConfiguration();
		result = "socket-unavailable";
		while (!stopped()) {
			const retryDelay = RETRY_DELAYS_MS[rounds];
			rounds++;
			result = "socket-unavailable";
			let outcome = await probe(socketPath, cwd, lifetime.signal);
			if (outcome === "ok" && !stopped()) {
				result = "ping-failed";
				outcome = await ping(url, lifetime.signal);
				if (outcome === "ok" && !stopped()) {
					result = "sent";
					break;
				}
			}
			if (outcome !== "retry" || retryDelay === undefined || stopped()) break;
			await wait(retryDelay, lifetime.signal);
		}
	} catch {
		// 資格情報、パスや例外の内容は journal に出さない。
	} finally {
		clearTimeout(timeout);
		clearInterval(wallCheck);
	}

	if (signalCode !== 0) result = "interrupted";
	process.exitCode = result === "interrupted" ? signalCode : exitCodes[result];
	process.stdout.on("error", () => {});
	process.stdout.write(`dle-heartbeat: ${result} (rounds=${rounds})\n`);
}

await run();
