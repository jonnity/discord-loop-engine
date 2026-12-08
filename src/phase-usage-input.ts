import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { isObject, parseStrictJson } from "./harness-json.ts";
import { absoluteTime } from "./usage-summary.ts";

export const usageHelp =
	"dle usage --from <ISO8601> --until <ISO8601> [--claude-home <dir>] [--context <json>] [--format json|markdown]";

export class InputError extends Error {}

export const string = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
export const absolutePath = (value: unknown) =>
	typeof value === "string" && path.isAbsolute(value) && !value.includes("\0") ? path.resolve(value) : undefined;

export function timestamp(value: unknown): number {
	if (typeof value !== "string") return Number.NaN;
	const parts =
		/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:[0-5]\d)$/i.exec(
			value,
		);
	if (!parts) return Number.NaN;
	const [, year, month, day] = parts;
	const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
	if (!Number.isFinite(+calendar) || calendar.toISOString().slice(0, 10) !== `${year}-${month}-${day}`)
		return Number.NaN;
	try {
		return absoluteTime(value);
	} catch {
		return Number.NaN;
	}
}

export function options(args: string[]) {
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const key = args[index] ?? "";
		const value = args[index + 1];
		if (
			!["--from", "--until", "--claude-home", "--context", "--format"].includes(key) ||
			flags.has(key) ||
			!value ||
			value.startsWith("--")
		)
			throw new InputError("集計の引数が不正です");
		flags.set(key, value);
	}
	const from = timestamp(flags.get("--from"));
	const until = timestamp(flags.get("--until"));
	const format = flags.get("--format") ?? "markdown";
	if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until > Date.now())
		throw new InputError("タイムゾーン付きの終了済み期間を指定してください");
	if (format !== "json" && format !== "markdown") throw new InputError("出力形式が不正です");
	return {
		from,
		until,
		format,
		context: flags.get("--context"),
		root: path.resolve(flags.get("--claude-home") ?? path.join(os.homedir(), ".claude"), "projects"),
	};
}

export type Mode = "harness" | "native" | "concierge";
export type Scope = "dle" | "unverified" | "out-of-scope";
export type Project = { project: string; mode: Mode; paths: string[] };
type Session = { project: Project; roots: string[] };
export type ProjectMatch = { project: Project | undefined; scope: Scope; reason: string };

export function contains(root: string, cwd: string): boolean {
	const relative = path.relative(root, cwd);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parseContext(value: unknown) {
	const bad = () => new InputError("集計コンテキストが不正です");
	if (!isObject(value) || value.schemaVersion !== 1 || !Array.isArray(value.projects) || !Array.isArray(value.sessions))
		throw bad();
	const projects = new Map<string, Project>();
	const paths = new Set<string>();
	for (const entry of value.projects) {
		if (!isObject(entry)) throw bad();
		const { project, mode } = entry;
		if (
			typeof project !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(project) ||
			project === "unknown" ||
			projects.has(project) ||
			(mode !== "harness" && mode !== "native" && mode !== "concierge") ||
			(project === "concierge") !== (mode === "concierge") ||
			!Array.isArray(entry.paths) ||
			entry.paths.length === 0
		)
			throw bad();
		const roots: string[] = [];
		for (const item of entry.paths) {
			const root = absolutePath(item);
			if (!root || paths.has(root)) throw bad();
			paths.add(root);
			roots.push(root);
		}
		projects.set(project, { project, paths: roots, mode });
	}
	const sessions = new Map<string, Session>();
	const matchPath = (cwd: string) => {
		let longest = -1;
		let candidate: Project | undefined;
		for (const project of projects.values()) {
			for (const root of project.paths) {
				if (root.length > longest && contains(root, cwd)) {
					longest = root.length;
					candidate = project;
				}
			}
		}
		return candidate;
	};
	for (const entry of value.sessions) {
		if (!isObject(entry)) throw bad();
		const id = string(entry.sessionId);
		const cwd = absolutePath(entry.cwd);
		const worktree = absolutePath(entry.worktreeRoot);
		const project = projects.get(string(entry.project) ?? "");
		if (!id || !cwd || !project || (entry.worktreeRoot !== undefined && !worktree)) throw bad();
		const roots = [...new Set(worktree ? [cwd, worktree] : [cwd])];
		if (
			roots.some((root) => {
				const candidate = matchPath(root);
				return candidate ? candidate !== project : root !== worktree && !(worktree && contains(worktree, root));
			})
		)
			throw bad();
		const previous = sessions.get(id);
		if (previous && (previous.project !== project || roots.some((root) => previous.roots.includes(root)))) throw bad();
		sessions.set(id, { project, roots: [...(previous?.roots ?? []), ...roots] });
	}
	const excluded = new Set<string>();
	if (value.outOfScopeSessions !== undefined) {
		if (!Array.isArray(value.outOfScopeSessions)) throw bad();
		for (const entry of value.outOfScopeSessions) {
			const id = string(entry);
			if (!id || sessions.has(id) || excluded.has(id)) throw bad();
			excluded.add(id);
		}
	}
	return (id: string | undefined, cwd: string | undefined): ProjectMatch => {
		if (id && excluded.has(id)) return { project: undefined, scope: "out-of-scope", reason: "explicitly-out-of-scope" };
		const declared = id ? sessions.get(id) : undefined;
		const candidate = cwd ? matchPath(cwd) : undefined;
		if (cwd && declared?.roots.some((root) => contains(root, cwd)) && (!candidate || candidate === declared.project))
			return { project: declared.project, scope: "dle", reason: "confirmed-session" };
		if (declared) return { project: undefined, scope: "unverified", reason: "session-cwd-mismatch" };
		if (candidate) return { project: candidate, scope: "unverified", reason: "registered-path-only" };
		return { project: undefined, scope: "unverified", reason: cwd ? "unregistered-path" : "missing-cwd" };
	};
}

export function context(file?: string): ReturnType<typeof parseContext> {
	try {
		const value = file
			? parseStrictJson(decoder.decode(readFileSync(file)))
			: { schemaVersion: 1, projects: [], sessions: [] };
		return parseContext(value);
	} catch {
		throw new InputError("集計コンテキストが不正または読取不能です");
	}
}

export type Diagnostics = Record<string, number>;
export function count(diagnostics: Diagnostics, reason: string, quantity = 1) {
	diagnostics[reason] = (diagnostics[reason] ?? 0) + quantity;
}

export type Layout = { kind: "main" | "subagent" | "unknown"; namespace: string; session?: string; agent?: string };
export type Source = { file: string; layout: Layout; stat: Stats };
const sameFile = (left: Stats, right: Stats) => left.ino === right.ino && left.dev === right.dev;
const sortNames = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function layoutOf(parts: string[]): Layout {
	const [directory = "", session = "", subdir, file] = parts;
	if (parts.length === 2 && session.length > 6)
		return { kind: "main", namespace: directory, session: session.slice(0, -6) };
	if (parts.length === 4 && subdir === "subagents" && file?.startsWith("agent-") && file.length > 12)
		return { kind: "subagent", namespace: directory, session, agent: file.slice(6, -6) };
	return { kind: "unknown", namespace: directory };
}

export function sources(inputRoot: string, diagnostics: Diagnostics): Source[] {
	const rootInfo = lstatSync(inputRoot);
	if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error();
	const root = realpathSync(inputRoot);
	const found: Source[] = [];
	const walk = (dir: string, parts: string[], expected: Stats) => {
		let names: string[];
		try {
			if (realpathSync(dir) !== dir || !sameFile(lstatSync(dir), expected)) throw new Error();
			names = readdirSync(dir).sort(sortNames);
		} catch {
			if (parts.length === 0) throw new Error();
			count(diagnostics, "unreadableDirectories");
			return;
		}
		if (!names.length) count(diagnostics, "emptyDirectories");
		for (const name of names) {
			const file = path.join(dir, name);
			try {
				const stat = lstatSync(file);
				const relative = [...parts, name];
				if (stat.isSymbolicLink()) count(diagnostics, "symlinks");
				else if (stat.isDirectory()) walk(file, relative, stat);
				else if (name.endsWith(".jsonl")) {
					if (stat.isFile()) found.push({ file, layout: layoutOf(relative), stat });
					else count(diagnostics, "nonRegularFiles");
				}
			} catch {
				count(diagnostics, "unreadableEntries");
			}
		}
	};
	walk(root, [], rootInfo);
	diagnostics.filesFound = found.length;
	return found;
}

const lineLimit = 4 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function readRows(
	source: Source,
	diagnostics: Diagnostics,
	accept: (row: Record<string, unknown> | undefined) => void,
): boolean {
	let fd: number | undefined;
	let stable = true;
	try {
		if (realpathSync(source.file) !== source.file) {
			count(diagnostics, "replacedFiles");
			return false;
		}
		fd = openSync(source.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const before = fstatSync(fd);
		if (!before.isFile() || !sameFile(source.stat, before)) {
			count(diagnostics, "replacedFiles");
			return false;
		}
		count(diagnostics, "filesRead");
		if (before.size === 0) count(diagnostics, "emptyFiles");
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let parts: Buffer[] = [];
		let length = 0;
		let offset = 0;
		while (offset < before.size) {
			const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - offset), offset);
			if (bytes === 0) break;
			offset += bytes;
			const data = chunk.subarray(0, bytes);
			let start = 0;
			while (start < bytes) {
				const newline = data.indexOf(10, start);
				const complete = newline >= 0;
				const end = complete ? newline : bytes;
				length += end - start;
				if (length <= lineLimit) parts.push(Buffer.from(chunk.subarray(start, end)));
				else parts = [];
				if (complete) {
					if (length > lineLimit) {
						count(diagnostics, "oversizedLines");
						count(diagnostics, "unknownWindowRows");
						accept(undefined);
					} else parseLine(Buffer.concat(parts, length), diagnostics, accept);
					parts = [];
					length = 0;
				}
				start = end + 1;
			}
		}
		if (length > 0) {
			count(diagnostics, "partialTails");
			if (length > lineLimit) count(diagnostics, "oversizedLines");
			count(diagnostics, "unknownWindowRows");
			accept(undefined);
		}
		const after = fstatSync(fd);
		if (offset < before.size || after.size < before.size) {
			count(diagnostics, "truncatedFiles");
			stable = false;
		} else if (after.size > before.size) count(diagnostics, "appendedFiles");
		else if (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
			count(diagnostics, "modifiedFiles");
			stable = false;
		}
		try {
			if (realpathSync(source.file) !== source.file || !sameFile(lstatSync(source.file), before)) throw new Error();
		} catch {
			count(diagnostics, "replacedFiles");
			stable = false;
		}
	} catch {
		if (fd === undefined && !existsAs(source)) count(diagnostics, "replacedFiles");
		else count(diagnostics, "unreadableFiles");
		stable = false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	return stable;
}

function existsAs(source: Source) {
	try {
		return sameFile(lstatSync(source.file), source.stat);
	} catch {
		return false;
	}
}

function parseLine(
	bytes: Buffer,
	diagnostics: Diagnostics,
	accept: (row: Record<string, unknown> | undefined) => void,
) {
	let text: string;
	try {
		text = decoder.decode(bytes);
	} catch {
		count(diagnostics, "invalidUtf8");
		count(diagnostics, "unknownWindowRows");
		accept(undefined);
		return;
	}
	if (!text.trim()) return;
	let row: unknown;
	try {
		row = JSON.parse(text);
	} catch {
		count(diagnostics, "invalidJson");
		count(diagnostics, "unknownWindowRows");
		accept(undefined);
		return;
	}
	if (!isObject(row)) {
		count(diagnostics, "invalidRow");
		count(diagnostics, "unknownWindowRows");
		accept(undefined);
		return;
	}
	accept(row);
}
