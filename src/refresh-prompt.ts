// 実機で実入力との識別を確認するまで、薄い文字を空欄として扱わない。
// 診断は入力欄の構造と数値属性だけを保存し、生captureはメモリから出さない。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { type FileHandle, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Tmux } from "./supervisor.ts";

export type PromptState = "empty" | "ghost-only" | "typed" | "unknown";
export type PromptReason =
	| "strict-empty"
	| "real-input"
	| "unrecognized-layout"
	| "unrecognized-style"
	| "unrecognized-control"
	| "unverified-renderer"
	| "verified-placeholder"
	| "unstable"
	| "capture-failed";

export interface PromptEvidence {
	state: PromptState;
	reason: PromptReason;
}

interface Geometry {
	width: number;
	height: number;
	x: number;
	y: number;
}
interface MaskedSpan {
	kind: "blank" | "masked";
	columns: number;
	dim: boolean;
	foreground: number[];
	attributes: number[];
}
export interface PromptSample extends PromptEvidence {
	schemaVersion: 1;
	at: number;
	tmuxVersion: string;
	width: number;
	height: number;
	cursor: { x: number; relativeRow: number } | null;
	frame: "recognized" | "unknown";
	spans: MaskedSpan[][];
	oldEmpty: boolean;
}

export function strictEmptyPrompt(pane: string): boolean {
	const lines = pane.split("\n").slice(-15);
	const index = lines.findLastIndex((line) => /^\s*❯/.test(line));
	if (index < 0 || !/^\s*❯\s*$/.test(lines[index] ?? "")) return false;
	// 区切り線より上に続きの入力があれば、先頭行が空でも割り込まない。
	const below = lines.slice(index + 1);
	const divider = below.findIndex((line) => /^\s*[─━-]{3,}\s*$/.test(line));
	return (divider < 0 ? below : below.slice(0, divider)).every((line) => !line.trim());
}

export function inspectPrompt(pane: string, evidence?: StyledPromptEvidence): PromptEvidence {
	if (strictEmptyPrompt(pane)) return { state: "empty", reason: "strict-empty" };
	if (evidence) return inspectPlaceholder(pane, evidence);
	if (/^\s*❯/m.test(pane) && !pane.includes("\x1b")) return { state: "typed", reason: "real-input" };
	return { state: "unknown", reason: "unrecognized-layout" };
}

interface Cell {
	text: string;
	dim: boolean;
	foreground: number[];
	attributes: number[];
}

function styledLines(raw: string, strict = false): Cell[][] | null {
	if (Buffer.byteLength(raw) > 65536) return null;
	const lines: Cell[][] = [[]];
	let dim = false;
	let foreground: number[] = [];
	const attributes = new Set<number>();
	let background: number[] = [];
	for (let i = 0; i < raw.length; ) {
		if (raw.startsWith("\x1b]", i)) {
			if (strict) return null;
			const rest = raw.slice(i + 2);
			const bel = rest.indexOf("\x07");
			const st = rest.indexOf("\x1b\\");
			let end = bel;
			if (end < 0 || (st >= 0 && st < end)) end = st;
			if (end < 0) return null;
			i += 2 + end + (end === st ? 2 : 1);
			continue;
		}
		if (raw[i] === "\x1b") {
			const match = /^\[([\d;]*)m/.exec(raw.slice(i + 1));
			if (!match || match[0].length > 128) return null;
			if (strict && /(^;|;;|;$)/.test(match[1] ?? "")) return null;
			const codes = (match[1] || "0").split(";").map(Number);
			for (let j = 0; j < codes.length; j++) {
				const code = codes[j];
				if (code === 0) {
					dim = false;
					foreground = [];
					background = [];
					attributes.clear();
				} else if (code === 2) dim = true;
				else if (code === 22) {
					dim = false;
					attributes.delete(1);
				} else if (code === 39) foreground = [];
				else if (code !== undefined && ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))) foreground = [code];
				else if (code === 38 || code === 48) {
					const count = codes[j + 1] === 5 ? 1 : 3;
					if (codes[j + 1] !== 5 && codes[j + 1] !== 2) return null;
					const color = codes.slice(j + 2, j + 2 + count);
					if (color.length !== count || color.some((n) => n < 0 || n > 255)) return null;
					const value = [code, codes[j + 1] ?? 0, ...color];
					if (code === 38) foreground = value;
					else background = value;
					j += count + 1;
				} else if (
					code !== undefined &&
					[1, 3, 4, 7, 23, 24, 27, 49, 40, 41, 42, 43, 44, 45, 46, 47, 100, 101, 102, 103, 104, 105, 106, 107].includes(
						code,
					)
				) {
					if (code === 23) attributes.delete(3);
					else if (code === 24) attributes.delete(4);
					else if (code === 27) attributes.delete(7);
					else if (code === 49) background = [];
					else if (code >= 40) background = [code];
					else attributes.add(code);
				} else return null;
			}
			i += 1 + match[0].length;
			continue;
		}
		const point = raw.codePointAt(i) ?? 0;
		const text = strict ? String.fromCodePoint(point) : (raw[i] ?? "");
		i += text.length;
		if (text === "\n") lines.push([]);
		else if (point < 32 || point === 127 || (strict && point >= 128 && point <= 159)) return null;
		else
			lines.at(-1)?.push({
				text,
				dim,
				foreground: [...foreground],
				attributes: [...attributes].sort((a, b) => a - b).concat(background),
			});
	}
	return lines;
}

/**
 * 属性付き capture（capture-pane -p -e）で、入力欄が淡色の候補（SGR 2 だけ）だけかを判定する。
 * plain は同じ判定で使った属性なしの capture。入力行の文字が食い違えば（撮る間に人が入力した等）偽。
 * 描画元の照合（#98）は整理の判断用。起こしは人の入力を消さないことだけが要るので、dim 以外の文字が無いことだけを見る。
 * 行の窓は経路側の inputText と同じく、末尾 \n が作る空要素を落とさずに末尾 15 行を数える（落とすと経路側と判定が食い違う）。
 */
export function ghostOnlyPrompt(styled: string, plain: string): boolean {
	return classifyPrompt(styled, plain) === "ghost";
}

/**
 * 入力欄の内訳。ghost は ghostOnlyPrompt と同じ条件（dim のみ）。real は属性付きの入力行が plain と一致したうえで
 * dim 以外の文字・色・属性がある場合で、人が打った証明ではなく「保護する入力」の意味。照合できなければ unknown。
 * 通知の表示専用に内訳を返す。送信の許可は ghost だけが使う。
 */
export function classifyPrompt(styled: string, plain: string): "ghost" | "real" | "unknown" {
	if (Buffer.byteLength(styled) > 65536) return "unknown";
	if (strictEmptyPrompt(plain)) return "unknown";
	const cells = styledLines(styled);
	if (!cells) return "unknown";
	const window = cells.slice(-15);
	const styledText = window.map((row) => row.map((cell) => cell.text).join(""));
	const plainText = plain.split("\n").slice(-15);
	const locate = (lines: string[]): number | null => {
		const index = lines.findLastIndex((line) => /^\s*❯/.test(line));
		if (index < 0) return null;
		const below = lines.slice(index + 1);
		const divider = below.findIndex((line) => /^\s*[─━-]{3,}\s*$/.test(line));
		return (divider < 0 ? below : below.slice(0, divider)).every((line) => !line.trim()) ? index : null;
	};
	const index = locate(plainText);
	if (index === null || locate(styledText) !== index) return "unknown";
	if ((styledText[index] ?? "").trimEnd() !== (plainText[index] ?? "").trimEnd()) return "unknown";
	const row = window[index] ?? [];
	const mark = row.findIndex((cell) => cell.text === "❯");
	if (mark < 0) return "unknown";
	const body = row.slice(mark + 1).filter((cell) => cell.text.trim() !== "");
	if (body.length === 0) return "unknown";
	return body.every((cell) => cell.dim && cell.foreground.length === 0 && cell.attributes.length === 0)
		? "ghost"
		: "real";
}

const CAPTURE_LIMIT = 65536;
const CAPTURE_TIMEOUT_MS = 2000;
const PLACEHOLDER_TEXT =
	/^[\x20-\x7e\u3041-\u3096\u30a1-\u30fa\u30fc\u3400-\u4dbf\u4e00-\u9fff\u3001-\u3002\uff01-\uff60]+$/u;
const PLACEHOLDER_ROW = /^❯\u00a0(.+)$/u;
const PANE_FORMAT =
	"#{version}\t#{pid}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_pid}\t#{pane_width}\t#{pane_height}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_in_mode}\t#{alternate_on}\t#{pane_input_off}\t#{pane_dead}\t#{pane_synchronized}";

interface PaneIdentity {
	version: string;
	serverPid: string;
	sessionId: string;
	windowId: string;
	paneId: string;
	pid: string;
}

interface PlaceholderPane extends PaneIdentity {
	geometry: Geometry;
	cursorVisible: boolean;
	inMode: boolean;
	alternate: boolean;
	inputOff: boolean;
	dead: boolean;
	synchronized: boolean;
}

interface RendererIdentity {
	id: string;
	process: string;
}

export type RendererVerifier = (serverPid: string, panePid: string) => Promise<RendererIdentity | null>;

export interface StyledPromptEvidence {
	plainWithTrailingSpaces: string;
	styledWithTrailingSpaces: string;
	geometry: Geometry;
	renderer: RendererIdentity;
	pane: PlaceholderPane;
}

type EvidenceFailure = "capture-failed" | "unstable" | "unverified-renderer" | "unrecognized-layout";
type PlaceholderCapture =
	| { kind: "verified"; evidence: StyledPromptEvidence }
	| { kind: "unknown"; reason: EvidenceFailure };

function visibleLines(pane: string) {
	const lines = pane.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function placeholderBody(lines: string[], width: number, y: number) {
	const body = PLACEHOLDER_ROW.exec(lines[y] ?? "")?.[1];
	const divider = "─".repeat(width);
	if (
		!body ||
		body.trim() !== body ||
		!PLACEHOLDER_TEXT.test(body) ||
		lines[y - 1] !== divider ||
		lines[y + 1] !== divider ||
		lines.findLastIndex((line) => /^\s*❯/.test(line)) !== y
	)
		return null;
	let columns = 2;
	for (const char of body) columns += char <= "\x7e" ? 1 : 2;
	return columns < width ? body : null;
}

export function mayHavePlaceholder(plain: string): boolean {
	if (Buffer.byteLength(plain) > CAPTURE_LIMIT) return false;
	const lines = visibleLines(plain);
	const width = lines.at(-4)?.length ?? 0;
	return width >= 4 && width <= 1000 && placeholderBody(lines, width, lines.length - 3) !== null;
}

function inspectPlaceholder(plain: string, evidence: StyledPromptEvidence): PromptEvidence {
	const unknown = (reason: PromptReason): PromptEvidence => ({ state: "unknown", reason });
	const { geometry, pane } = evidence;
	const { width, height, x, y } = geometry;
	const lines = visibleLines(plain);
	if (
		lines.length !== height ||
		y !== height - 3 ||
		x !== 2 ||
		!pane.cursorVisible ||
		!pane.alternate ||
		!canInput(pane)
	)
		return unknown("unrecognized-layout");
	const body = placeholderBody(lines, width, y);
	if (!body) return unknown("unrecognized-layout");
	const padded = visibleLines(evidence.plainWithTrailingSpaces);
	if (
		padded.length !== height ||
		!lines.every((line, i) => {
			const longer = padded[i] ?? "";
			return longer.startsWith(line) && /^ *$/.test(longer.slice(line.length));
		})
	)
		return unknown("unstable");
	const styled = styledLines(evidence.styledWithTrailingSpaces, true);
	if (!styled) return unknown("unrecognized-control");
	if (styled.at(-1)?.length === 0 && evidence.styledWithTrailingSpaces.endsWith("\n")) styled.pop();
	if (styled.length !== height || !styled.every((line, i) => line.map((cell) => cell.text).join("") === padded[i]))
		return unknown("unstable");
	const rawLine = visibleLines(evidence.styledWithTrailingSpaces)[y] ?? "";
	const neutral = (cell: Cell) => cell.foreground.length === 0 && cell.attributes.length === 0;
	const input = styled[y] ?? [];
	if (rawLine === padded[y] && input.every((cell) => neutral(cell) && !cell.dim))
		return { state: "typed", reason: "real-input" };
	const expected = `\x1b[39m❯\u00a0\x1b[2m${body}\x1b[0m`;
	if (!rawLine.startsWith(expected) || !/^ *$/.test(rawLine.slice(expected.length)))
		return unknown("unrecognized-style");
	const end = 2 + [...body].length;
	if (!input.every((cell, i) => neutral(cell) && cell.dim === (i >= 2 && i < end)))
		return unknown("unrecognized-style");
	return { state: "ghost-only", reason: "verified-placeholder" };
}

function parsePlaceholderPane(text: string): PlaceholderPane | null {
	const values = text.replace(/\n$/, "").split("\t");
	const [version, serverPid, sessionId, windowId, paneId, pid, w, h, cx, cy, cursor, mode, alternate, off, dead, sync] =
		values;
	if (
		values.length !== 16 ||
		!/^\d{1,3}\.\d{1,3}[a-z]?$/.test(version ?? "") ||
		!validPid(serverPid) ||
		!validPid(pid) ||
		!sessionId ||
		!/^\$\d+$/.test(sessionId) ||
		!windowId ||
		!/^@\d+$/.test(windowId) ||
		!paneId ||
		!/^%\d+$/.test(paneId) ||
		![w, h, cx, cy].every((n) => /^\d{1,4}$/.test(n ?? "")) ||
		![cursor, mode, alternate, off, dead, sync].every((n) => n === "0" || n === "1")
	)
		return null;
	const width = Number(w);
	const height = Number(h);
	const x = Number(cx);
	const y = Number(cy);
	if (width < 1 || width > 1000 || height < 1 || height > 1000 || x >= width || y >= height) return null;
	return {
		version: version ?? "",
		serverPid,
		sessionId,
		windowId,
		paneId,
		pid,
		geometry: { width, height, x, y },
		cursorVisible: cursor === "1",
		inMode: mode === "1",
		alternate: alternate === "1",
		inputOff: off === "1",
		dead: dead === "1",
		synchronized: sync === "1",
	};
}

function validPid(pid: string | undefined): pid is string {
	return !!pid && /^[1-9]\d{0,9}$/.test(pid);
}

function canInput(pane: PlaceholderPane) {
	return !pane.inMode && !pane.inputOff && !pane.dead && !pane.synchronized;
}

function samePane(a: PaneIdentity, b: PaneIdentity) {
	return (
		a.version === b.version &&
		a.serverPid === b.serverPid &&
		a.sessionId === b.sessionId &&
		a.windowId === b.windowId &&
		a.paneId === b.paneId &&
		a.pid === b.pid
	);
}

function sameRenderer(a: RendererIdentity, b: RendererIdentity | null) {
	return b !== null && a.id === b.id && a.process === b.process;
}

export function samePlaceholder(a: StyledPromptEvidence, b: StyledPromptEvidence) {
	return (
		samePane(a.pane, b.pane) &&
		a.geometry.width === b.geometry.width &&
		a.geometry.height === b.geometry.height &&
		a.geometry.x === b.geometry.x &&
		a.geometry.y === b.geometry.y &&
		sameRenderer(a.renderer, b.renderer) &&
		a.plainWithTrailingSpaces === b.plainWithTrailingSpaces &&
		a.styledWithTrailingSpaces === b.styledWithTrailingSpaces
	);
}

async function readWithin<T>(
	run: Tmux,
	work: (read: (args: string[]) => Promise<string>, signal: AbortSignal) => Promise<T>,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T | null> {
	const controller = new AbortController();
	const timeoutMs = Math.min(CAPTURE_TIMEOUT_MS, options.timeoutMs ?? CAPTURE_TIMEOUT_MS);
	const signal = controller.signal;
	const abort = () => controller.abort();
	const stopped = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
	const timer = setTimeout(abort, timeoutMs);
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.signal?.aborted) abort();
	try {
		if (signal.aborted) return null;
		const read = async (args: string[]) => {
			if (signal.aborted) throw new Error("capture-failed");
			const result = await run(args, { signal, timeoutMs, maxBuffer: CAPTURE_LIMIT });
			if (!result.ok || Buffer.byteLength(result.stdout) > CAPTURE_LIMIT || signal.aborted)
				throw new Error("capture-failed");
			return result.stdout;
		};
		return await Promise.race([work(read, signal), stopped]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
		abort();
	}
}

export async function capturePlaceholderEvidence(
	run: Tmux,
	target: string,
	plain: string,
	verify: RendererVerifier,
	options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<PlaceholderCapture> {
	if (!mayHavePlaceholder(plain)) return { kind: "unknown", reason: "unrecognized-layout" };
	const result = await readWithin<PlaceholderCapture>(
		run,
		async (read, signal) => {
			const args = ["display-message", "-p", "-t", target, PANE_FORMAT];
			const before = await read(args);
			const pane = parsePlaceholderPane(before);
			if (!pane) return { kind: "unknown", reason: "unstable" };
			if (pane.version !== "3.4") return { kind: "unknown", reason: "unverified-renderer" };
			if (!canInput(pane) || !pane.alternate || !pane.cursorVisible || pane.geometry.x !== 2)
				return { kind: "unknown", reason: "unrecognized-layout" };
			const renderer = await verify(pane.serverPid, pane.pid);
			if (!renderer) return { kind: "unknown", reason: "unverified-renderer" };
			const plainWithTrailingSpaces = await read(["capture-pane", "-p", "-N", "-t", pane.paneId]);
			const styledWithTrailingSpaces = await read(["capture-pane", "-p", "-N", "-e", "-t", pane.paneId]);
			if (before !== (await read(args))) return { kind: "unknown", reason: "unstable" };
			if (signal.aborted || !sameRenderer(renderer, await verify(pane.serverPid, pane.pid)))
				return { kind: "unknown", reason: "unstable" };
			return {
				kind: "verified",
				evidence: { pane, geometry: pane.geometry, renderer, plainWithTrailingSpaces, styledWithTrailingSpaces },
			};
		},
		options,
	);
	return result ?? { kind: "unknown", reason: "capture-failed" };
}

export async function stillPlaceholderPane(
	run: Tmux,
	target: string,
	evidence: StyledPromptEvidence,
	verify: RendererVerifier,
): Promise<boolean> {
	return (
		(await readWithin(run, async (read) => {
			const pane = parsePlaceholderPane(await read(["display-message", "-p", "-t", target, PANE_FORMAT]));
			return (
				pane !== null &&
				canInput(pane) &&
				samePane(evidence.pane, pane) &&
				sameRenderer(evidence.renderer, await verify(pane.serverPid, pane.pid))
			);
		})) ?? false
	);
}

// H1 の実入力対照と配布元の照合を通過した SHA-256 と描画 ID だけを登録する。
const VERIFIED_PLACEHOLDER_BUILDS: ReadonlyMap<string, string> = new Map();

async function processStart(pid: string) {
	const raw = await readFile(`/proc/${pid}/stat`, "utf8");
	// comm は空白と括弧を含められるので、最後の閉じ括弧の後ろから列を数える。
	const [state, parent, ...rest] = raw
		.slice(raw.lastIndexOf(")") + 2)
		.trimEnd()
		.split(" ");
	const start = rest[17];
	if (!state || state === "Z" || !parent || !start || !/^\d+$/.test(start)) throw new Error("invalid-process");
	return { parent, start };
}

async function namespace(pid: string) {
	const ns = await stat(`/proc/${pid}/ns/pid`, { bigint: true });
	return `${ns.dev}:${ns.ino}`;
}

async function fileIdentity(f: FileHandle) {
	const info = await f.stat({ bigint: true });
	if (!info.isFile()) throw new Error("invalid-executable");
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function createPlaceholderRendererVerifier(
	approved: ReadonlyMap<string, string> = VERIFIED_PLACEHOLDER_BUILDS,
): RendererVerifier {
	const completed = new Map<string, string | null>();
	const pending = new Set<string>();
	const hashExecutable = async (file: FileHandle, key: string) => {
		try {
			const hash = createHash("sha256");
			for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
			if ((await fileIdentity(file)) === key) completed.set(key, approved.get(hash.digest("hex")) ?? null);
		} catch {
			/* 読み切れない実行ファイルのハッシュは証拠にしない。 */
		} finally {
			await file.close().catch(() => {});
			pending.delete(key);
		}
	};
	return async (serverPid, panePid) => {
		if (!approved.size || !validPid(serverPid) || !validPid(panePid)) return null;
		const proc = `/proc/${panePid}/exe`;
		let file: FileHandle | undefined;
		try {
			const identity = async () => {
				const [local, server, pane, serverStart, paneStart] = await Promise.all([
					namespace("self"),
					namespace(serverPid),
					namespace(panePid),
					processStart(serverPid),
					processStart(panePid),
				]);
				if (local !== server || local !== pane || paneStart.parent !== serverPid) throw new Error("unverified-process");
				return `${local}:${serverStart.start}:${paneStart.start}`;
			};
			const before = await identity();
			file = await open(proc, constants.O_RDONLY);
			const key = await fileIdentity(file);
			// exec の差替えも検出するため、保持した fd と現在の実行ファイルを照合する。
			const current = await open(proc, constants.O_RDONLY);
			try {
				if (key !== (await fileIdentity(current)) || before !== (await identity())) return null;
			} finally {
				await current.close();
			}
			if (completed.has(key)) {
				const id = completed.get(key);
				return id ? { id, process: `${before}:${key}` } : null;
			}
			if (!pending.has(key)) {
				pending.add(key);
				void hashExecutable(file, key);
				file = undefined;
			}
		} catch {
			return null;
		} finally {
			await file?.close().catch(() => {});
		}
		return null;
	};
}

export function maskPrompt(raw: string, meta: Geometry, version: string, at: number): PromptSample {
	const sample: PromptSample = {
		schemaVersion: 1,
		at,
		tmuxVersion: /^\d{1,3}\.\d{1,3}[a-z]?$/.test(version) ? version : "unknown",
		width: meta.width,
		height: meta.height,
		cursor: null,
		frame: "unknown",
		spans: [],
		oldEmpty: false,
		state: "unknown",
		reason: "unrecognized-layout",
	};
	const lines = styledLines(raw);
	if (!lines) return { ...sample, reason: "unrecognized-control" };
	const plain = lines.map((line) => line.map((cell) => cell.text).join(""));
	sample.oldEmpty = strictEmptyPrompt(plain.join("\n"));
	const index = plain.findLastIndex((line, i) => i >= plain.length - 15 && /^ *❯ /.test(line));
	const line = plain[index] ?? "";
	const divider = /^ *[─━-]{3,} *$/;
	if (index < 1 || !divider.test(plain[index - 1] ?? "") || !divider.test(plain[index + 1] ?? "")) return sample;
	if (!/^ *❯ [\x20-\x7e]*$/.test(line) || line.length > meta.width || plain.length > meta.height + 1) return sample;
	if (meta.y !== index || meta.x < 0 || meta.x >= meta.width) return sample;
	const start = line.indexOf("❯") + 2;
	const cells = (lines[index] ?? []).slice(start);
	const spans: MaskedSpan[] = [];
	for (const cell of cells) {
		const span: MaskedSpan = {
			kind: cell.text === " " ? "blank" : "masked",
			columns: 1,
			dim: cell.dim,
			foreground: cell.foreground,
			attributes: cell.attributes,
		};
		const prev = spans.at(-1);
		if (prev && JSON.stringify({ ...prev, columns: 1 }) === JSON.stringify(span)) prev.columns++;
		else spans.push(span);
	}
	sample.frame = "recognized";
	sample.cursor = { x: meta.x, relativeRow: 0 };
	sample.spans = [spans];
	if (sample.oldEmpty) return { ...sample, state: "empty", reason: "strict-empty" };
	// 肯定できる実機署名は未登録。任意のdim/灰色を候補と推定しない。
	if (cells.some((c) => c.text !== " " && (c.dim || c.foreground.length || c.attributes.length)))
		return { ...sample, reason: "unrecognized-style" };
	return { ...sample, state: "typed", reason: "real-input" };
}

// Linux/WSL2 の fd 相対パスを使い、親dirの差替えでも symlink を辿らない。
function privateDirectory(home: string): number {
	let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	const rootUid = fstatSync(fd).uid;
	try {
		const parts = home.split("/").filter(Boolean);
		for (const [i, part] of [...parts, "refresh", "prompt-once-v1"].entries()) {
			const entry = `/proc/self/fd/${fd}/${part}`;
			if (i >= parts.length) {
				try {
					mkdirSync(entry, { mode: 0o700 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			}
			const next = openSync(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			closeSync(fd);
			fd = next;
			const info = fstatSync(fd);
			const uid = process.getuid?.();
			if (info.uid !== uid && info.uid !== rootUid) throw new Error("unsafe-directory");
			if (i >= parts.length - 1 && info.uid !== uid) throw new Error("unsafe-owner");
			if (info.mode & 0o022 && !(info.uid === rootUid && info.mode & 0o1000 && i < parts.length - 1))
				throw new Error("unsafe-directory");
			if (i >= parts.length && (info.mode & 0o777) !== 0o700) throw new Error("unsafe-mode");
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function exclusiveJson(dir: number, name: string, value: object) {
	const fd = openSync(
		`/proc/self/fd/${dir}/${name}`,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		writeFileSync(fd, `${JSON.stringify(value)}\n`);
	} finally {
		closeSync(fd);
	}
}

function readGeometry(text: string, pane: string): Geometry | null {
	const fields = text.trim().split("\t");
	if (fields.length !== 6 || fields[0] !== pane || !/^\$\d+$/.test(fields[1] ?? "")) return null;
	if (fields.slice(2).some((field) => !/^\d{1,4}$/.test(field))) return null;
	const [width = 0, height = 0, x = -1, y = -1] = fields.slice(2).map(Number);
	if (width < 1 || width > 1000 || height < 1 || height > 1000 || x >= width || y >= height) return null;
	return { width, height, x, y };
}

export async function samplePrompt(
	home: string,
	pane: string,
	injected?: Tmux,
	timeoutMs = 2000,
	signal?: AbortSignal,
): Promise<0 | 1 | 2 | 3> {
	if (!path.isAbsolute(home) || path.normalize(home) !== home || !/^%\d+$/.test(pane)) return 2;
	let dir: number;
	try {
		dir = privateDirectory(home);
	} catch {
		return 1;
	}
	try {
		try {
			exclusiveJson(dir, "claim.json", { schemaVersion: 1, at: Date.now() });
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "EEXIST" ? 3 : 1;
		}
		let reason: PromptReason = "capture-failed";
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const run: Tmux =
				injected ??
				((args) =>
					new Promise((resolve) => {
						execFile(
							"tmux",
							args,
							{ timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 65536, signal: controller.signal },
							(error, stdout) => resolve({ ok: !error, stdout }),
						);
					}));
			const read = async (args: string[]) => {
				if (controller.signal.aborted) throw new Error("capture-failed");
				const result = await run(args);
				if (!result.ok || Buffer.byteLength(result.stdout) > 65536 || controller.signal.aborted)
					throw new Error("capture-failed");
				return result.stdout;
			};
			const obtain = async () => {
				const version = (await read(["-V"])).trim().replace(/^tmux /, "");
				const args = [
					"display-message",
					"-p",
					"-t",
					pane,
					"#{pane_id}\t#{session_id}\t#{pane_width}\t#{pane_height}\t#{cursor_x}\t#{cursor_y}",
				];
				const before = await read(args);
				const meta = readGeometry(before, pane);
				if (!meta) throw new Error("capture-failed");
				const raw = await read(["capture-pane", "-p", "-e", "-t", pane]);
				const after = await read(args);
				if (before !== after) {
					reason = "unstable";
					throw new Error("unstable");
				}
				return maskPrompt(raw, meta, version, Date.now());
			};
			const sample = await Promise.race([
				obtain(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => {
							controller.abort();
							reject(new Error("capture-failed"));
						},
						Math.min(2000, timeoutMs),
					);
				}),
			]);
			if (sample.reason === "unrecognized-control") {
				reason = sample.reason;
				throw new Error("capture-failed");
			}
			// 保存DTOは自由文字列を受け付けず、既知の数値・enumだけから作ったものを再構築する。
			exclusiveJson(dir, "sample.json", validatedSample(sample));
			return 0;
		} catch {
			try {
				exclusiveJson(dir, "failure.json", { schemaVersion: 1, reason });
			} catch {}
			return 1;
		} finally {
			clearTimeout(timer);
			controller.abort();
			signal?.removeEventListener("abort", abort);
		}
	} finally {
		closeSync(dir);
	}
}

function validatedSample(s: PromptSample): PromptSample {
	const integer = (value: number, max: number) => {
		if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error("invalid-sample");
		return value;
	};
	if (
		!["empty", "typed", "unknown"].includes(s.state) ||
		!["strict-empty", "real-input", "unrecognized-layout", "unrecognized-style"].includes(s.reason)
	)
		throw new Error("invalid-sample");
	if (s.frame !== "recognized" && s.frame !== "unknown") throw new Error("invalid-sample");
	if (s.spans.length > 15) throw new Error("invalid-sample");
	return {
		schemaVersion: 1,
		at: integer(s.at, Number.MAX_SAFE_INTEGER),
		tmuxVersion: /^\d{1,3}\.\d{1,3}[a-z]?$/.test(s.tmuxVersion) ? s.tmuxVersion : "unknown",
		width: integer(s.width, 1000),
		height: integer(s.height, 1000),
		cursor: s.cursor ? { x: integer(s.cursor.x, s.width - 1), relativeRow: integer(s.cursor.relativeRow, 14) } : null,
		frame: s.frame,
		spans: s.spans.map((row) => {
			if (row.length > s.width || row.reduce((n, span) => n + span.columns, 0) > s.width)
				throw new Error("invalid-sample");
			return row.map((span) => {
				if (span.kind !== "blank" && span.kind !== "masked") throw new Error("invalid-sample");
				if (span.foreground.length > 5 || span.attributes.length > 32) throw new Error("invalid-sample");
				return {
					kind: span.kind,
					columns: integer(span.columns, s.width),
					dim: span.dim === true,
					foreground: span.foreground.map((v) => integer(v, 255)),
					attributes: span.attributes.map((v) => integer(v, 255)),
				};
			});
		}),
		oldEmpty: s.oldEmpty === true,
		state: s.state,
		reason: s.reason,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	const controller = new AbortController();
	const abort = () => controller.abort();
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, abort);
	process.stdout.on("error", () => {
		process.exitCode = 1;
		controller.abort();
	});
	let code = 2;
	if (args.length === 5 && args[0] === "sample" && args[1] === "--home" && args[3] === "--pane")
		code = await samplePrompt(args[2] ?? "", args[4] ?? "", undefined, 2000, controller.signal);
	process.exitCode = controller.signal.aborted ? 1 : code;
	const messages = ["saved", "failed", "invalid-arguments", "already-claimed"];
	process.stdout.write(`prompt-sample: ${messages[code]}\n`);
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(name, abort);
}
