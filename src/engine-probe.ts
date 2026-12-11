import { Socket } from "node:net";
import { type ClientMessage, PROTOCOL_VERSION, send } from "./protocol.ts";

const IPC_TIMEOUT_MS = 3_000;
const IPC_LINE_LIMIT = 4 * 1024;

export type Attempt = "ok" | "retry" | "reject";

export function remainingTime(duration: number) {
	const monotonicEnd = performance.now() + duration;
	const wallEnd = Date.now() + duration;
	return () => Math.min(monotonicEnd - performance.now(), wallEnd - Date.now());
}

export function isWelcome(line: Buffer): boolean {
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

export function probe(socketPath: string, cwd: string, stop: AbortSignal): Promise<Attempt> {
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
