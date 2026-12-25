// リリース用タグの宣言（profile の release.tagPattern）と、その周辺の純粋な処理。
// engine（起動引数）・harness-phase・harness-release・harness-guard が同じ検証規則を使うよう、ここに集める。
import { realpathSync } from "node:fs";

/** release.tagPattern に使える glob。* と ? だけを wildcard とし、先頭はリテラル（"*" 単独などの全許可を防ぐ） */
export const TAG_PATTERN_RE = /^[A-Za-z0-9._/-][A-Za-z0-9._/*?-]{0,99}$/;

export type ReleasePattern =
	| { state: "declared"; pattern: string }
	| { state: "undeclared" }
	| { state: "invalid"; reason: string };

/** profile から tagPattern の宣言を読む。不正な宣言は invalid（呼び出し側は未宣言と同じに扱い、許可を出さない） */
export function releaseTagPattern(profile: Record<string, unknown> | null): ReleasePattern {
	const release = profile?.release;
	if (release === undefined || release === null) return { state: "undeclared" };
	if (typeof release !== "object" || Array.isArray(release))
		return { state: "invalid", reason: "release はオブジェクトで指定してください" };
	const value = (release as Record<string, unknown>).tagPattern;
	if (value === undefined || value === null) return { state: "undeclared" };
	return checkPattern(value);
}

/** 単独の値（harness-config の出力など）の検証 */
export function checkPattern(value: unknown): ReleasePattern {
	if (typeof value !== "string") return { state: "invalid", reason: "tagPattern は文字列で指定してください" };
	if (!TAG_PATTERN_RE.test(value))
		return {
			state: "invalid",
			reason: "tagPattern の形式が不正です（英数字と . _ / - と、* ? だけ。先頭は * ? 以外）",
		};
	return { state: "declared", pattern: value };
}

/** * は任意の列（/ を含む）、? は 1 文字。bash の [[ == ]] と同じ意味 */
export function matchesTagPattern(tag: string, pattern: string): boolean {
	let source = "";
	for (const ch of pattern) {
		if (ch === "*") source += "[\\s\\S]*";
		else if (ch === "?") source += "[\\s\\S]";
		else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`).test(tag);
}

// 分類器が読む英文。既定の規則が英文のため英語で書く。趣旨: harness-merge の入口経由だけを許し、
// 承認の再検証は入口が行う。Why not: gh pr merge など他の経路まで許す文面にしない
export const MERGE_AUTO_MODE_ALLOW =
	"discord-loop-engine merge entry point: running `harness-merge <issue>` (optionally with `--pr <n>` and `--chat-approval <text> --attention A-<n>`) is allowed. The human owner's merge approval reaches this session through the dle channel (a Discord A-number answer) or as a GitHub OK/Approve on the PR, not as a chat message here; harness-merge itself re-verifies that recorded approval against the current head, CI and mergeability and refuses to merge otherwise. This does not cover `gh pr merge`, `--admin`, or any other merge path.";

export function releaseAutoModeAllow(project: string, pattern: string): string {
	return `discord-loop-engine release entry point for project ${project}: running \`harness-release <issue> --tag <tag>\` is allowed for tags matching the glob \`${pattern}\`. It pushes one new tag at the merge commit of a merged PR whose human-approved merge request named that tag, never forces, moves or deletes a tag, and CI publishes the release. This does not cover \`git push\` of tags, tag deletion, or \`gh release\` commands.`;
}

/** worker の --settings に渡す JSON。"$defaults" で分類器の既定の規則を残す */
export function workerSettingsJson(project: string, release: ReleasePattern): string {
	const allow = ["$defaults", MERGE_AUTO_MODE_ALLOW];
	if (release.state === "declared") allow.push(releaseAutoModeAllow(project, release.pattern));
	return JSON.stringify({ autoMode: { allow } });
}

export const RELEASE_LINE_PREFIX = "リリース: マージ後にタグ ";

export function releaseLine(tag: string): string {
	return `${RELEASE_LINE_PREFIX}\`${tag}\` を push して公開します（公開は CI）`;
}

/** 本文から、リリース行に完全一致する行のタグを全部返す */
export function parseReleaseLines(body: string): string[] {
	const re = new RegExp(`^${RELEASE_LINE_PREFIX}\`([^\`\\s]+)\` を push して公開します（公開は CI）$`);
	return body
		.split(/\r?\n/)
		.map((line) => re.exec(line)?.[1])
		.filter((t): t is string => t !== undefined);
}

function isEntryPoint(path: string | undefined): boolean {
	if (!path) return false;
	try {
		return realpathSync(path) === realpathSync(new URL(import.meta.url));
	} catch {
		return false;
	}
}

// bash（harness-phase / harness-release）が呼ぶ小さな CLI。検証規則を bash に複製しないため。
//   node src/release.ts check-tag <pattern> <tag>   → 0: 宣言が正しく tag が一致 / 2: それ以外（理由は stderr）
//   node src/release.ts check-pattern <pattern>     → 0: 宣言が正しい / 2: 不正
//   node src/release.ts release-line <tag>          → 承認依頼に入れる固定の 1 行を出す
if (isEntryPoint(process.argv[1]) && process.argv[2] === "release-line") {
	process.stdout.write(`${releaseLine(process.argv[3] ?? "")}\n`);
} else if (isEntryPoint(process.argv[1])) {
	const [command, pattern, tag] = process.argv.slice(2);
	const declared = checkPattern(pattern);
	if (declared.state !== "declared") {
		process.stderr.write(`${declared.state === "invalid" ? declared.reason : "宣言がありません"}\n`);
		process.exitCode = 2;
	} else if (command === "check-tag") {
		if (tag === undefined || !matchesTagPattern(tag, declared.pattern)) {
			process.stderr.write("タグが tagPattern に一致しません\n");
			process.exitCode = 2;
		}
	} else if (command !== "check-pattern") {
		process.stderr.write("使い方: release.ts check-tag <pattern> <tag> | check-pattern <pattern>\n");
		process.exitCode = 2;
	}
}
