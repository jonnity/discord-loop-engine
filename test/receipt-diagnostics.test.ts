import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	formatReceiptFailure,
	inspectReceipt,
	MediaVerificationError,
	normalizeReceipt,
	parseReceiptFailure,
	receiptFailure,
	verifyAttachment,
} from "../src/notification-receipt.ts";

const message = {
	id: "12345678901234567890",
	channel_id: "2",
	attachments: [
		{
			id: "4",
			filename: "demo.mp4",
			size: 5,
			url: "https://cdn.discordapp.com/attachments/2/4/demo.mp4",
			content_type: "video/mp4",
		},
	],
};
const failure = (stage: string, reason: string) => (error: unknown) => {
	assert.ok(error instanceof MediaVerificationError);
	assert.deepEqual(error.failure, { stage, reason });
	assert.equal(error.message.includes("\x1b"), false);
	assert.doesNotMatch(error.message, /https:|Bot secret|\n/);
	return true;
};
// 添付の失敗は stage/reason と、判定に使った項目の期待値・実測値まで確かめる。
const attachmentFailure = (reason: string, details: object) => (error: unknown) => {
	assert.ok(error instanceof MediaVerificationError);
	assert.deepEqual(error.failure, {
		stage: "attachment",
		reason,
		expectedContentType: "video/mp4",
		...details,
	});
	assert.equal(error.message, formatReceiptFailure(receiptFailure(error)));
	assert.equal(error.message.includes("\x1b"), false);
	assert.doesNotMatch(error.message, /https:|Bot secret|\n|token|signature/);
	for (const [key, value] of Object.entries({ expectedContentType: "video/mp4", ...details }))
		assert.ok(error.message.includes(` ${key}=${value ?? "unavailable"}`), error.message);
	return true;
};

test("#75 T1: 受領検査は content_type だけ取り込み、size・url は取り込まない", () => {
	const good = inspectReceipt(message, "1", "2");
	assert.deepEqual(good.receipt, normalizeReceipt(message, "1", "2"));
	assert.equal(good.receipt?.message_id, message.id);
	assert.equal(good.failure, undefined);
	assert.deepEqual(good.receipt?.attachments, [{ id: "4", filename: "demo.mp4", content_type: "video/mp4" }]);
	// サイズが不正でも失敗にしない（サイズは判定に使わない）。型が文字列でなければ null
	const odd = inspectReceipt(
		{ ...message, attachments: [{ id: "4", filename: "demo.mp4", size: -1, content_type: 5 }] },
		"1",
		"2",
	);
	assert.equal(odd.failure, undefined);
	assert.deepEqual(odd.receipt?.attachments, [{ id: "4", filename: "demo.mp4", content_type: null }]);
	for (const [raw, guild, expected, stage, reason] of [
		[undefined, "1", "2", "message", "missing"],
		[{ ...message, id: "bad" }, "1", "2", "message", "invalid"],
		[message, "1", "3", "channel", "mismatch"],
		[message, undefined, "2", "guild", "unavailable"],
		[{ ...message, attachments: [{}] }, "1", "2", "attachment", "invalid"],
		[{ ...message, attachments: [{ id: "x", filename: "a.mp4" }] }, "1", "2", "attachment", "invalid"],
		[{ ...message, attachments: [{ id: "4", filename: 5 }] }, "1", "2", "attachment", "invalid"],
	] as const) {
		const result = inspectReceipt(raw, guild, expected);
		assert.deepEqual(result.failure, { stage, reason });
		assert.deepEqual(result.receipt, normalizeReceipt(raw, guild, expected));
	}
	assert.equal(inspectReceipt(message, undefined, "2").receipt?.link_error, "guild-unavailable");
});

test("#75 T4: 診断は組合せを許可し、証拠つきの添付失敗は外部入力から作れない", () => {
	for (const raw of [null, {}, { stage: "guild", reason: "missing" }, { stage: "https://secret", reason: "x\n" }])
		assert.throws(() => parseReceiptFailure(raw), failure("input", "invalid"));
	assert.deepEqual(receiptFailure(Error("https://secret\nBot secret")), {
		stage: "verification",
		reason: "unexpected",
	});
	assert.equal(
		formatReceiptFailure(parseReceiptFailure({ stage: "channel", reason: "metadata-mismatch" })),
		"stage=channel reason=metadata-mismatch 段階=チャンネル照合 理由=GETの応答IDが期待するチャンネルIDと一致しない",
	);
	const parsed = parseReceiptFailure({ stage: "guild", reason: "fetch-failed", secret: "Bot secret\nhttps://secret" });
	assert.deepEqual(parsed, { stage: "guild", reason: "fetch-failed" });
	assert.equal(
		formatReceiptFailure(parsed),
		"stage=guild reason=fetch-failed 段階=guild確認 理由=投稿先の情報を取得できない",
	);
	assert.deepEqual(parseReceiptFailure({ stage: "attachment", reason: "invalid" }), {
		stage: "attachment",
		reason: "invalid",
	});
	for (const [stage, reason] of [
		["attachment", "missing"],
		["attachment", "filename-mismatch"],
		["attachment", "content-type-mismatch"],
		["attachment", "mismatch"],
		["attachment-url", "invalid"],
		["download", "failed"],
		["integrity", "mismatch"],
		["integrity", "body-fingerprint-mismatch"],
	])
		assert.throws(() => parseReceiptFailure({ stage, reason, expectedFilename: "a.mp4" }), failure("input", "invalid"));
});

test("#75 T3: 添付の判定は成功と3種の失敗を、期待値と実測値つきで分ける", () => {
	const receipt = normalizeReceipt(message, "1", "2");
	assert.deepEqual(verifyAttachment(receipt, "demo.mp4"), {
		filename: "demo.mp4",
		contentType: "video/mp4",
		verified: true,
	});
	assert.throws(
		() => verifyAttachment(normalizeReceipt({ ...message, attachments: [] }, "1", "2"), "demo.mp4"),
		attachmentFailure("missing", {
			expectedFilename: "demo.mp4",
			actualFilename: null,
			actualContentType: null,
			attachmentCount: 0,
		}),
	);
	assert.throws(
		() => verifyAttachment(receipt, "other.mp4"),
		attachmentFailure("filename-mismatch", {
			expectedFilename: "other.mp4",
			actualFilename: "demo.mp4",
			actualContentType: "video/mp4",
			attachmentCount: 1,
		}),
	);
	const typed = (content_type?: string) =>
		normalizeReceipt({ ...message, attachments: [{ id: "4", filename: "demo.mp4", content_type }] }, "1", "2");
	assert.throws(
		() => verifyAttachment(typed("application/octet-stream"), "demo.mp4"),
		attachmentFailure("content-type-mismatch", {
			expectedFilename: "demo.mp4",
			actualFilename: "demo.mp4",
			actualContentType: "application/octet-stream",
			attachmentCount: 1,
		}),
	);
	assert.throws(
		() => verifyAttachment(typed(undefined), "demo.mp4"),
		attachmentFailure("content-type-mismatch", {
			expectedFilename: "demo.mp4",
			actualFilename: "demo.mp4",
			actualContentType: null,
			attachmentCount: 1,
		}),
	);
	// ガード
	assert.throws(() => verifyAttachment(undefined, "demo.mp4"), failure("message", "missing"));
	assert.throws(
		() => verifyAttachment(normalizeReceipt(message, undefined, "2"), "demo.mp4"),
		failure("guild", "unavailable"),
	);
	assert.throws(
		() => verifyAttachment({ ...receipt, url: "https://discord.com/channels/1/2/3" }, "demo.mp4"),
		failure("message", "invalid"),
	);
	assert.throws(() => verifyAttachment({ ...receipt, attachments: "x" }, "demo.mp4"), failure("message", "invalid"));
	assert.throws(() => verifyAttachment(receipt, ""), failure("input", "invalid"));
});

test("#75 T3: 診断は1行で、外部の危険な文字を表示せず unavailable にする", () => {
	const receipt = normalizeReceipt(
		{
			...message,
			attachments: [
				{ id: "4", filename: "https://secret?token=x\nBot secret\x1b.mp4", content_type: "video/mp4\nBot secret" },
			],
		},
		"1",
		"2",
	);
	try {
		verifyAttachment(receipt, "demo.mp4");
		assert.fail("失敗するはず");
	} catch (error) {
		assert.ok(error instanceof MediaVerificationError);
		assert.equal(error.message.split("\n").length, 1);
		assert.doesNotMatch(error.message, /https:|token|Bot secret/);
		assert.equal(error.message.includes("\x1b"), false);
		assert.match(
			error.message,
			/ actualFilename=unavailable expectedContentType=video\/mp4 actualContentType=unavailable attachmentCount=1$/,
		);
	}
});

test("#75 T4: CLIの不正JSONでもstdoutは空、stderrは秘密なしの1行", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-cli-"));
	try {
		const bad = path.join(dir, "bad.json");
		writeFileSync(bad, "https://secret?token=x\nBot secret\x1b");
		for (const args of [["webhook-normalize", bad, bad, "https://secret"]]) {
			const r = spawnSync(process.execPath, ["src/notification-receipt.ts", ...args], {
				encoding: "utf8",
				timeout: 10000,
			});
			assert.equal(r.status, 1);
			assert.equal(r.stdout, "");
			assert.match(r.stderr, /stage=input reason=invalid/);
			assert.equal(r.stderr.trim().split("\n").length, 1);
			assert.equal(r.stderr.includes("\x1b"), false);
			assert.doesNotMatch(r.stderr, /https:|Bot secret| at /);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#75 T1/T4: webhook metadata欠落を捏造せず、threadと任意診断をJSONで返す", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-webhook-"));
	try {
		const messageFile = path.join(dir, "message.json"),
			metaFile = path.join(dir, "meta.json");
		writeFileSync(messageFile, JSON.stringify(message));
		for (const [meta, expected] of [
			[{ channel_id: "9", guild_id: "1" }, undefined],
			[{}, { stage: "guild", reason: "unavailable" }],
			[{ channel_id: "9" }, { stage: "guild", reason: "unavailable" }],
		] as const) {
			writeFileSync(metaFile, JSON.stringify(meta));
			const r = spawnSync(
				process.execPath,
				[
					"src/notification-receipt.ts",
					"webhook-normalize",
					messageFile,
					metaFile,
					"https://discord.com/api/webhooks/123/token?thread_id=2",
				],
				{ encoding: "utf8", timeout: 10000 },
			);
			assert.equal(r.status, 0, r.stderr);
			assert.equal(r.stderr, "");
			const result = JSON.parse(r.stdout);
			assert.equal(result.status, "posted");
			assert.equal(result.source, "webhook");
			assert.equal(result.attention, null);
			assert.deepEqual(result.discord_error, expected);
			if (Object.keys(meta).length) assert.equal(result.discord.channel_id, "2");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
