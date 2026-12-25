// harness-guard のタグ規則の判定部（release.tagPattern を宣言したプロジェクトだけ。bin/harness-guard が呼ぶ）。
// コマンドを分割し、各コマンドの実行ファイル・サブコマンド・引数の位置で「タグや Release の書き込みと確定できる操作」だけを止める。
// 引用符の中の本文（git commit -m "…" や --body "…"）は見ない。tagPattern は形式の判定にだけ使い、
// ブランチ名との一致では止めない（v* を宣言しても git push origin vendor-x は通す）。
// Why not 全体の文字列への grep: 本文や別コマンドの引数（git fetch --tags && git push …）まで止めてしまうため。
import { realpathSync } from "node:fs";
import { parseCommands, type Word } from "./harness-guard-codex.ts";
import { checkPattern } from "./release.ts";

export type ReleaseGuardResult = "skip" | "pass" | "tag-push" | "tag-ref" | "release-write" | "api-write";

const COMMAND_LIMIT = 256 * 1024;
const JSON_LIMIT = 1024 * 1024;

// git の大域オプションのうち、値を取るもの
const GIT_GLOBAL_VALUES = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--exec-path",
	"--config-env",
]);
const PUSH_VALUES = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const TAG_LIST_FLAGS = new Set(["-l", "--list", "--no-column", "--column", "-i", "--ignore-case"]);
const TAG_LIST_VALUES = new Set([
	"--contains",
	"--no-contains",
	"--points-at",
	"--merged",
	"--no-merged",
	"--sort",
	"--format",
]);
const RELEASE_WRITES = new Set(["create", "delete", "edit", "upload", "delete-asset"]);
const API_WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

// opaque な語（$VAR を含む）は、展開より前の固定部分だけを見る
const text = (w: Word | undefined): string => (w ? (w.kind === "literal" ? w.text : w.prefix) : "");
const literal = (w: Word | undefined): string | undefined => (w?.kind === "literal" ? w.text : undefined);
const basename = (w: Word | undefined): string | undefined => {
	const t = literal(w);
	return t === undefined ? undefined : t.slice(t.lastIndexOf("/") + 1);
};

function classifyGit(argv: Word[]): ReleaseGuardResult {
	let i = 1;
	for (; i < argv.length; i++) {
		const w = argv[i];
		const t = literal(w);
		if (t === undefined) return "pass"; // opaque なサブコマンドは判定しない（残る限界）
		if (!t.startsWith("-")) break;
		if (GIT_GLOBAL_VALUES.has(t)) i++;
	}
	const sub = literal(argv[i]);
	const args = argv.slice(i + 1);
	if (sub === "push") return classifyPush(args);
	if (sub === "tag") return classifyTag(args);
	if (sub === "update-ref") {
		return args.some((w) => text(w).includes("refs/tags/") || literal(w) === "--stdin") ? "tag-ref" : "pass";
	}
	return "pass";
}

function classifyPush(args: Word[]): ReleaseGuardResult {
	for (const w of args) {
		const t = text(w);
		if (["--tags", "--follow-tags", "--mirror"].includes(literal(w) ?? "") || t.includes("refs/tags/"))
			return "tag-push";
	}
	// git push <remote> tag <名前> は refs/tags/<名前> を送る構文
	for (let i = 0; i < args.length; i++) {
		const t = literal(args[i]);
		if (t === undefined) continue;
		if (PUSH_VALUES.has(t)) {
			i++;
			continue;
		}
		if (!t.startsWith("-") && t === "tag") return "tag-push";
	}
	return "pass";
}

function classifyTag(args: Word[]): ReleaseGuardResult {
	if (args.length === 0) return "pass";
	let listMode = false;
	for (let i = 0; i < args.length; i++) {
		const t = literal(args[i]);
		if (t === undefined) return listMode ? "pass" : "tag-ref";
		// -d / -f は一覧の形でも止める（-fd などの束ねた短いオプションも）
		if (t === "--delete" || t === "--force" || /^-[a-zA-Z]*[df][a-zA-Z]*$/.test(t)) return "tag-ref";
		if (t === "-l" || t === "--list") {
			listMode = true;
			continue;
		}
		if (TAG_LIST_FLAGS.has(t) || /^-n\d*$/.test(t)) continue;
		if (TAG_LIST_VALUES.has(t)) {
			if (args[i + 1] && !text(args[i + 1]).startsWith("-")) i++;
			continue;
		}
		if (/^--(contains|no-contains|points-at|merged|no-merged|sort|format|column)=/.test(t)) continue;
		if (!t.startsWith("-") && listMode) continue; // -l の後ろの語は一覧の絞り込みパターン
		return "tag-ref";
	}
	return "pass";
}

// gh の -R/--repo <値> を読み飛ばして、残りの語を返す
function ghWords(argv: Word[]): Word[] {
	const out: Word[] = [];
	for (let i = 1; i < argv.length; i++) {
		const t = literal(argv[i]);
		if (t === "-R" || t === "--repo") {
			i++;
			continue;
		}
		if (t?.startsWith("--repo=")) continue;
		const w = argv[i];
		if (w) out.push(w);
	}
	return out;
}

function classifyGh(argv: Word[]): ReleaseGuardResult {
	const words = ghWords(argv);
	const sub = literal(words[0]);
	if (sub === "release") {
		const action = words.slice(1).find((w) => !text(w).startsWith("-"));
		return RELEASE_WRITES.has(literal(action) ?? "") ? "release-write" : "pass";
	}
	if (sub === "api") {
		const args = words.slice(1);
		const target = args.some((w) => /refs\/tags|git\/refs|\/releases/.test(text(w)));
		if (!target) return "pass";
		let write = false;
		for (let i = 0; i < args.length; i++) {
			const t = literal(args[i]) ?? "";
			let method: string | undefined;
			if (t === "-X" || t === "--method") method = literal(args[i + 1]);
			else if (t.startsWith("--method=")) method = t.slice(9);
			else if (/^-X./.test(t)) method = t.slice(2);
			if (method !== undefined && API_WRITE_METHODS.has(method.toUpperCase())) write = true;
			if (
				/^(-f|-F|--field|--raw-field|--input)$/.test(t) ||
				/^(--field|--raw-field|--input)=/.test(t) ||
				/^-[fF]./.test(t)
			)
				write = true;
		}
		return write ? "api-write" : "pass";
	}
	return "pass";
}

function classifyArgv(argv: Word[]): ReleaseGuardResult {
	const name = basename(argv[0]);
	if (name === "git") return classifyGit(argv);
	if (name === "gh") return classifyGh(argv);
	return "pass";
}

const FRAGMENT_SPLIT = /[;&|()`\n]/;
const LEADING = /^(?:[\s${!]+|(?:if|then|elif|else|do|while|until|time)(?=\s))/;

// 分割できない入力（$( )・サブシェル・here-doc など）の代替の検査。断片の先頭が git / gh のときだけ表と同じ語で判定する
function classifyFragments(command: string): ReleaseGuardResult {
	for (const raw of command.split(FRAGMENT_SPLIT)) {
		let fragment = raw;
		for (let next = fragment.replace(LEADING, ""); next !== fragment; next = fragment.replace(LEADING, ""))
			fragment = next;
		const words = fragment
			.split(/\s+/)
			.map((x) => x.replace(/["']/g, ""))
			.filter((x) => x !== "");
		const first = words[0];
		if (first === undefined) continue;
		const name = first.slice(first.lastIndexOf("/") + 1);
		if (name !== "git" && name !== "gh") continue;
		const argv: Word[] = words.map((t) => ({ kind: "literal", text: t, quoted: false }));
		// 代替の検査では git の大域オプションは -C / -c だけ読み飛ばす（classifyGit と同じ処理）
		const result = classifyArgv(argv);
		if (result !== "pass") return result;
	}
	return "pass";
}

export function classifyReleaseCommand(command: string, pattern: string): ReleaseGuardResult {
	if (checkPattern(pattern).state !== "declared") return "skip";
	if (command.length === 0 || command.includes("\0") || Buffer.byteLength(command) > COMMAND_LIMIT) return "pass";
	const commands = parseCommands(command);
	if (!commands) return classifyFragments(command);
	for (const argv of commands) {
		const result = classifyArgv(argv);
		if (result !== "pass") return result;
	}
	return "pass";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function classifyHookInput(pattern: string): Promise<ReleaseGuardResult> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
		size += chunk.length;
		// 上限超過後も書き手が SIGPIPE を受けないよう stdin を読み切る。
		if (size > JSON_LIMIT) chunks.length = 0;
		else chunks.push(chunk);
	}
	if (size > JSON_LIMIT) return "pass";
	try {
		const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
		if (isRecord(input) && isRecord(input.tool_input) && typeof input.tool_input.command === "string") {
			return classifyReleaseCommand(input.tool_input.command, pattern);
		}
	} catch {
		return "pass";
	}
	return "pass";
}

function isEntryPoint(path: string | undefined): boolean {
	if (!path) return false;
	try {
		return realpathSync(path) === realpathSync(new URL(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint(process.argv[1])) {
	process.stdout.write(`${await classifyHookInput(process.argv[2] ?? "")}\n`);
}
