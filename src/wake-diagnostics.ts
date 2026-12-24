// 起こしの見送りと開発用 channel の確認について、人へ知らせる内容を作る純関数。I/O を持たない。
// 画面の文字は秘密を含みうるので、人に見せる抜粋は必ず safeHead を通す（journal・状態ファイルには残さない）。

import type { WakeDetail } from "./supervisor.ts";

/** 見送りが続いたとき、最初に知らせるまでの時間 */
export const DEFER_NOTICE_AFTER_MS = 15 * 60_000;
/** 状態が変わらないまま続くときの再通知の間隔 */
export const DEFER_RENOTICE_MS = 60 * 60_000;
/** 抜粋の最大コードポイント数 */
export const HEAD_MAX = 40;
const MASK = "[伏字]";

export type PromptView = { kind: "ghost" | "real"; head: string } | { kind: "empty" | "unknown"; head: "" };

export type ScreenNotice =
	| { kind: "wake"; detail: WakeDetail; elapsedMinutes: number; view: PromptView }
	| { kind: "channel"; reason: "unexpected" | "send-error" | "timeout"; head: string };

// biome-ignore lint/suspicious/noControlCharactersInRegex: 画面由来の制御文字を除くのに要る
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 同上
const CSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 同上
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

const LABEL = "(?:bearer|password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|authorization)";
const LABEL_TAIL = "[A-Za-z0-9_-]*";
// 「for root」「of the db」のような前置詞句（値ではない）
const PREPOSITION = "\\s+(?:for|of)\\s+[^\\s:=]+";
const VALUE = `(?:(?:basic|bearer|digest|token|negotiate)\\s+)?(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|\\S+)`;
/** 規則を当てる前に切る長さ。先頭 40 文字しか使わないので、長い入力で正規表現が遅くならないようにする */
const INPUT_MAX = 2048;

const SECRET_RULES: RegExp[] = [
	// トークンの接頭辞が分かる値
	/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs]|AKIA|ASIA|AIza|glpat)[-_A-Za-z0-9]{8,}/,
	/\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/,
	// Bearer・password・token 等のあとに続く値
	// ラベルの直後に = か : が続く形。前の文字は問わない（PGPASSWORD=…、…_TOKEN=… も対象）。値は scheme と引用符つきの語も含む
	new RegExp(`${LABEL}${LABEL_TAIL}(?:${PREPOSITION})?\\s*[:=]\\s*${VALUE}`, "i"),
	// 「password is …」「password for root is …」のように is/are/was で値が続く形
	new RegExp(
		`(?<![A-Za-z0-9])${LABEL}${LABEL_TAIL}(?:${PREPOSITION})?\\s+(?:is|are|was)(?![A-Za-z0-9])\\s*[:=]?\\s*${VALUE}`,
		"i",
	),
	/\bbearer\s+\S+/i,
	// URL の認証情報・クエリ・フラグメント
	/https?:\/\/[^\s/@]*@\S*/i,
	/https?:\/\/\S*[?#]\S*/i,
	// 20 文字以上の英数字の連続
	/[A-Za-z0-9]{20,}/,
	// ハイフン・下線・ドットで区切られた長い鍵（数字を含むものだけ。固定コマンドの名前を誤認しない）
	/(?=[A-Za-z0-9_.-]*\d)[A-Za-z0-9][A-Za-z0-9_.-]{23,}/,
];

function maskSecrets(text: string): string {
	let out = text;
	for (const rule of SECRET_RULES) out = out.replace(new RegExp(rule.source, `${rule.flags.replace("g", "")}g`), MASK);
	return out;
}

/**
 * 画面の一部を人に見せてよい 1 行にする。SGR・OSC は解釈して除き、解釈できない ESC があれば抜粋なし（空）。
 * 秘密の検査は切り詰める前に行う（40 文字の境界をまたぐ鍵を半端に残さない）。
 * 短い秘密や自由記述の個人情報までは検出できない。
 */
export function safeHead(rawInput: string): string {
	const codePoints = Array.from(rawInput);
	const cut = codePoints.length > INPUT_MAX;
	const raw = cut ? codePoints.slice(0, INPUT_MAX).join("") : rawInput;
	let stripped = raw.replace(OSC, "").replace(CSI, "");
	// 切断位置が値の途中でも秘密を残さないよう、末尾の不完全な語は伏せる
	if (cut) stripped = stripped.replace(/[A-Za-z0-9_\-./+=]+$/, MASK);
	if (stripped.includes("\x1b")) return "";
	const spaced = stripped.replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
	let text = maskSecrets(spaced);
	// 制御文字で分断された鍵は、つなげた形でも検査する。つなげて初めて見つかるなら全体を伏せる
	const joined = stripped.replace(CONTROLS, "");
	if (text === spaced && maskSecrets(joined) !== joined) text = MASK;
	text = text.replace(/@/g, "＠").replace(/`/g, "'").replace(/</g, "＜").replace(/>/g, "＞");
	return Array.from(text).slice(0, HEAD_MAX).join("");
}

function sameView(a: PromptView, b: PromptView): boolean {
	return a.kind === b.kind && a.head === b.head;
}

/**
 * 見送りの通知を出すか。初回は 15 分以上続いた最初の観測、以後は表示の組（kind, head）が変わったとき、
 * または前回の通知から 60 分たったとき。比較は丸め前のミリ秒で行う。
 */
export function deferNoticeDue(input: {
	nowMs: number;
	sinceMs: number;
	last: { atMs: number; view: PromptView } | null;
	view: PromptView;
}): boolean {
	if (input.nowMs - input.sinceMs < DEFER_NOTICE_AFTER_MS) return false;
	if (!input.last) return true;
	return !sameView(input.last.view, input.view) || input.nowMs - input.last.atMs >= DEFER_RENOTICE_MS;
}

/**
 * 開発用 channel の確認画面の分類（plain の画面だけを見る）。
 * known: 見出し・選択中の「local development」・未選択の「Exit」がこの順にあり、他の選択肢が無いもの。
 * unexpected: 開発用 channel の確認らしい手掛かりはあるが known でないもの（文言・選択・順序の変化）。
 * other: 無関係な画面。
 */
export function classifyDevChannelScreen(plain: string): "known" | "unexpected" | "other" {
	const lines = plain
		.split("\n")
		.slice(-40)
		.map((line) =>
			line
				.replace(/\u00a0/g, " ")
				.replace(/[│┃║]/g, " ")
				.trim(),
		)
		.filter((line) => line !== "");
	const hint = lines.some((line) => /development channel|local development|dangerously-load/i.test(line));
	if (!hint) return "other";
	const heading = lines.indexOf("WARNING: Loading development channels");
	const options = lines.flatMap((line, index) => (/^(?:❯\s*)?\d+\.\s/.test(line) ? [{ line, index }] : []));
	const selected = lines.filter((line) => line.startsWith("❯"));
	const known =
		heading >= 0 &&
		options.length === 2 &&
		options[0]?.line === "❯ 1. I am using this for local development" &&
		options[1]?.line === "2. Exit" &&
		selected.length === 1 &&
		heading < (options[0]?.index ?? -1) &&
		(options[0]?.index ?? 0) < (options[1]?.index ?? 0);
	return known ? "known" : "unexpected";
}

/** 確認画面の先頭付近の非空行から、人に見せる抜粋を作る */
export function channelHead(plain: string): string {
	const lines = plain
		.split("\n")
		.map((line) => line.replace(/[│┃║]/g, " ").trim())
		.filter(Boolean)
		.slice(0, 3);
	return safeHead(lines.join(" "));
}

/** 人へ送る本文。画面由来の抜粋は『』で囲み、モデルへの指示にならない定型文と分ける */
export function formatScreenNotice(name: string, notice: ScreenNotice): string {
	if (notice.kind === "wake") {
		const state =
			notice.view.kind === "empty"
				? "入力欄は空"
				: notice.view.kind === "unknown"
					? "入力欄の状態は取得不能"
					: `入力欄 ${notice.view.kind}${notice.view.head ? `『${notice.view.head}』` : ""}`;
		return `起床を ${notice.elapsedMinutes} 分見送り中（${notice.detail}）。${state}。`;
	}
	const how = `\`tmux attach\` で ${name} の確認画面を開いて確認してください。`;
	const head = notice.head ? `画面の先頭『${notice.head}』。` : "画面の先頭は取得不能。";
	if (notice.reason === "unexpected")
		return `開発用 channel の確認が想定外の文言のため、何も送っていません。${head}${how}`;
	if (notice.reason === "send-error")
		return `開発用 channel の確認へ Enter を送れませんでした（結果不明）。${head}${how}`;
	return `開発用 channel の確認が続いて接続できません。${head}${how}`;
}
