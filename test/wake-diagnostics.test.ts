// 起こしの見送り通知と開発用 channel 確認の純関数が保証すること:
// - 抜粋は 40 コードポイントまで、制御文字は空白、秘密らしい値は丸ごと伏せる
// - 見送り通知は 15 分で初回、以後は表示の変化か前回から 60 分
// - 開発用 channel の確認は、既知の形だけ known、近い別形は unexpected、無関係は other
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	channelHead,
	classifyDevChannelScreen,
	deferNoticeDue,
	formatScreenNotice,
	type PromptView,
	safeHead,
} from "../src/wake-diagnostics.ts";

test("safeHead: 固定コマンドはそのまま残り、40 コードポイントで切る", () => {
	assert.equal(safeHead("/discord-loop-engine:issue-loop"), "/discord-loop-engine:issue-loop");
	assert.equal(Array.from(safeHead("あ".repeat(39))).length, 39);
	assert.equal(Array.from(safeHead("あ".repeat(40))).length, 40);
	assert.equal(Array.from(safeHead("あ".repeat(41))).length, 40);
	assert.equal(safeHead("😀".repeat(41)), "😀".repeat(40));
});

test("safeHead: 改行・制御文字・双方向制御は空白にして 1 行にする", () => {
	assert.equal(safeHead("a\r\nb\x07c\x7fd\u202ee"), "a b c d e");
});

test("safeHead: SGR・OSC は除き、解釈できない ESC は抜粋なし", () => {
	assert.equal(safeHead("\x1b[2mhello\x1b[0m \x1b]0;title\x07world"), "hello world");
	assert.equal(safeHead("a\x1bXb"), "");
});

test("safeHead: 19 文字の英数字は残し、20 文字以上は伏せる", () => {
	assert.equal(safeHead("a".repeat(19)), "a".repeat(19));
	assert.equal(safeHead(`x ${"b".repeat(20)} y`), "x [伏字] y");
});

test("safeHead: 秘密は切り詰め前に検査し、40 文字の境界をまたぐ鍵も半端に残さない", () => {
	const text = `${"x".repeat(30)} ${"K".repeat(25)}`;
	const out = safeHead(text);
	assert.ok(!out.includes("K"), out);
	assert.equal(safeHead("Bearer abcdef"), "[伏字]");
	assert.equal(safeHead("password=hunter2"), "[伏字]");
	assert.equal(safeHead("ghp_abcdefghij1234"), "[伏字]");
	assert.equal(safeHead("see https://example.com/p?token=abc"), "see [伏字]");
	assert.equal(safeHead("key a1b2-c3d4-e5f6-a7b8-c9d0-e1f2"), "key [伏字]");
});

test("safeHead: 制御文字で分断された長い列も伏せる", () => {
	assert.equal(safeHead(`${"a".repeat(10)}\x07${"b".repeat(10)}`), "[伏字]");
});

test("safeHead: メンション・バッククォート・リンク展開を無害にする", () => {
	const out = safeHead("@everyone `x` <https://a.b>");
	assert.ok(!out.includes("@") && !out.includes("`") && !out.includes("<"), out);
});

const ghost = (head: string): PromptView => ({ kind: "ghost", head });
const MIN = 60_000;

test("deferNoticeDue: 15 分の境界で初回 1 回", () => {
	const base = { sinceMs: 0, last: null, view: ghost("a") };
	assert.equal(deferNoticeDue({ ...base, nowMs: 899_999 }), false);
	assert.equal(deferNoticeDue({ ...base, nowMs: 900_000 }), true);
	assert.equal(deferNoticeDue({ ...base, nowMs: 900_001 }), true);
});

test("deferNoticeDue: 通知後は表示が変わるか 60 分たったときだけ", () => {
	const last = { atMs: 15 * MIN, view: ghost("a") };
	const at = (nowMs: number, view: PromptView) => deferNoticeDue({ nowMs, sinceMs: 0, last, view });
	assert.equal(at(20 * MIN, ghost("a")), false);
	assert.equal(at(20 * MIN, { kind: "real", head: "a" }), true);
	assert.equal(at(20 * MIN, ghost("b")), true);
	assert.equal(at(75 * MIN - 1, ghost("a")), false);
	assert.equal(at(75 * MIN, ghost("a")), true);
});

const KNOWN = "WARNING: Loading development channels\n❯ 1. I am using this for local development\n  2. Exit";

test("classifyDevChannelScreen: 既知の形だけ known", () => {
	assert.equal(classifyDevChannelScreen(KNOWN), "known");
	assert.equal(classifyDevChannelScreen(`│ ${KNOWN.split("\n").join(" │\n│ ")} │`), "known");
});

test("classifyDevChannelScreen: 文言・選択・順序が違えば unexpected、無関係なら other", () => {
	assert.equal(classifyDevChannelScreen(KNOWN.replace("❯ 1.", "  1.").replace("  2.", "❯ 2.")), "unexpected");
	assert.equal(classifyDevChannelScreen(KNOWN.replace("local development", "production")), "unexpected");
	assert.equal(classifyDevChannelScreen(KNOWN.replace("WARNING: Loading", "NOTICE: Loading")), "unexpected");
	assert.equal(classifyDevChannelScreen(`${KNOWN}\n  3. Always allow`), "unexpected");
	assert.equal(classifyDevChannelScreen("I am using this for local development"), "unexpected");
	assert.equal(classifyDevChannelScreen("Is this a project you trust?\n❯ No, exit\n  Yes"), "other");
	assert.equal(classifyDevChannelScreen(""), "other");
});

test("formatScreenNotice: 原因・状態・抜粋を含み、取得不能は明示する", () => {
	const text = formatScreenNotice("w", {
		kind: "wake",
		detail: "screen-changing",
		elapsedMinutes: 15,
		view: ghost("/discord-loop-engine:issue-loop"),
	});
	assert.match(text, /15 分/);
	assert.match(text, /screen-changing/);
	assert.match(text, /ghost『\/discord-loop-engine:issue-loop』/);
	assert.match(
		formatScreenNotice("w", {
			kind: "wake",
			detail: "offline",
			elapsedMinutes: 16,
			view: { kind: "unknown", head: "" },
		}),
		/取得不能/,
	);
	assert.match(formatScreenNotice("w", { kind: "channel", reason: "unexpected", head: "" }), /取得不能/);
});

test("channelHead: 先頭の非空行を無害化して返す", () => {
	assert.equal(channelHead("\n\n  WARNING: x \n second\n"), "WARNING: x second");
});

test("safeHead: ラベルに続く値は 'is' や '_' 連結・'/' を含む値でも丸ごと伏せる", () => {
	for (const text of [
		"my password is hunter2",
		"the token is abc123",
		"export OPENAI_API_KEY=abcd1234",
		"aws_secret_access_key = wJalrXUtnFEMI/K7MDENG",
		"Bearer abcdef",
		"password=hunter2",
	]) {
		const out = safeHead(text);
		assert.ok(out.includes("[伏字]"), `${text} => ${out}`);
		assert.ok(!/hunter2|abc123|abcd1234|wJalr|K7MDENG|abcdef/.test(out), `${text} => ${out}`);
	}
	assert.equal(safeHead("my password is hunter2"), "my [伏字]");
});

test("safeHead: scheme・引用符つきの値・環境変数名のラベルも値まで伏せる", () => {
	for (const [text, secret] of [
		["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
		["Authorization: Bearer abc.def", "abc.def"],
		['password: "my pass"', "pass"],
		["password = 'x y'", "y'"],
		['password: "unterminated value', "value"],
		["PGPASSWORD=abc psql", "abc"],
		["GITHUB_TOKEN: abcd", "abcd"],
	] as const) {
		const out = safeHead(text);
		assert.ok(out.includes("[伏字]"), `${text} => ${out}`);
		assert.ok(!out.includes(secret), `${text} => ${out}`);
	}
});

test("safeHead: for/of の前置詞句を飛ばして is・:・= の後ろの値を伏せる。値が無い形は伏せない", () => {
	for (const text of ["the password for root is hunter2", "password for root: hunter2", "password of db = hunter2"]) {
		const out = safeHead(text);
		assert.ok(!out.includes("hunter2"), `${text} => ${out}`);
	}
	assert.equal(safeHead("password for root"), "password for root");
	assert.equal(safeHead("token budget exceeded: 5000"), "token budget exceeded: 5000");
	assert.equal(safeHead("Enter a secret key to continue"), "Enter a secret key to continue");
});

test("safeHead: 長い入力でも遅くならず、切断位置の不完全な語を残さない", () => {
	const started = performance.now();
	safeHead("a-".repeat(50000));
	assert.ok(performance.now() - started < 100, `${performance.now() - started}ms`);
	assert.equal(safeHead(`${"x ".repeat(1100)}tail`), "x ".repeat(20));
});
