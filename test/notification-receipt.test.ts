import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MediaVerificationError,
	normalizeReceipt,
	verifyAttachment,
	webhookTarget,
} from "../src/notification-receipt.ts";

test("receipt: 3ID は文字列のまま、thread/query を維持する", () => {
	const target = webhookTarget("https://discord.com/api/webhooks/123/token?thread_id=456&wait=false");
	assert.equal(new URL(target.post).searchParams.get("wait"), "true");
	assert.equal(new URL(target.post).searchParams.get("thread_id"), "456");
	assert.equal(target.meta, "https://discord.com/api/webhooks/123/token");
	assert.equal(
		normalizeReceipt({ id: "789", channel_id: "456", attachments: [] }, "123", "456")?.url,
		"https://discord.com/channels/123/456/789",
	);
	assert.equal(normalizeReceipt({ id: "789", channel_id: "999", attachments: [] }, "123", "456"), undefined);
});

const post = (attachments: object[]) => normalizeReceipt({ id: "789", channel_id: "456", attachments }, "123", "456");
const file = { id: "111", filename: "demo-3-h264.mp4", content_type: "video/mp4" };

test("receipt: ファイル名と content-type が合えば、サイズ・URL が送信時と違っても通る", () => {
	const rewritten = post([{ ...file, size: 999999, url: "https://cdn.discordapp.com/attachments/1/2/x?signature=s" }]);
	assert.deepEqual(verifyAttachment(rewritten, "demo-3-h264.mp4"), {
		filename: "demo-3-h264.mp4",
		contentType: "video/mp4",
		verified: true,
	});
	// 取り込むのは判定に使う項目だけ。署名付き URL・サイズは残さない
	assert.deepEqual(rewritten?.attachments, [file]);
	for (const content_type of ["video/mp4; codecs=avc1", "VIDEO/MP4"])
		assert.equal(verifyAttachment(post([{ ...file, content_type }]), "demo-3-h264.mp4").verified, true);
	// 同名の添付が複数あっても、条件を満たすものが1件あれば通る
	const many = post([
		{ ...file, filename: "other.mp4" },
		{ ...file, id: "112", content_type: "application/octet-stream" },
		{ ...file, id: "113" },
	]);
	assert.equal(verifyAttachment(many, "demo-3-h264.mp4").verified, true);
});

test("receipt: 添付なし・名前違い・型違い・型欠落は、期待値と実測値つきで失敗する", () => {
	const fail = (receipt: unknown) => {
		try {
			verifyAttachment(receipt, "demo-3-h264.mp4");
		} catch (error) {
			assert.ok(error instanceof MediaVerificationError);
			return error.failure;
		}
		throw Error("失敗するはず");
	};
	const base = { expectedFilename: "demo-3-h264.mp4", expectedContentType: "video/mp4", stage: "attachment" };
	assert.deepEqual(fail(post([])), {
		...base,
		reason: "missing",
		actualFilename: null,
		actualContentType: null,
		attachmentCount: 0,
	});
	assert.deepEqual(fail(post([{ ...file, filename: "renamed.mp4" }])), {
		...base,
		reason: "filename-mismatch",
		actualFilename: "renamed.mp4",
		actualContentType: "video/mp4",
		attachmentCount: 1,
	});
	for (const [content_type, actual] of [
		["application/octet-stream", "application/octet-stream"],
		["video/quicktime", "video/quicktime"],
		[undefined, null],
	] as const)
		assert.deepEqual(fail(post([{ ...file, content_type }])), {
			...base,
			reason: "content-type-mismatch",
			actualFilename: "demo-3-h264.mp4",
			actualContentType: actual,
			attachmentCount: 1,
		});
});
