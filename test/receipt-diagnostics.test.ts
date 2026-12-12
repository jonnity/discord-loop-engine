import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	fingerprint,
	formatReceiptFailure,
	inspectReceipt,
	MediaVerificationError,
	normalizeReceipt,
	parseReceiptFailure,
	receiptFailure,
	verifyMedia,
} from "../src/notification-receipt.ts";

const message = {
	id: "12345678901234567890",
	channel_id: "2",
	attachments: [{ id: "4", filename: "demo.mp4", size: 5, url: "https://cdn.discordapp.com/attachments/2/4/demo.mp4" }],
};
const failure = (stage: string, reason: string) => (error: unknown) => {
	assert.ok(error instanceof MediaVerificationError);
	assert.deepEqual(error.failure, { stage, reason });
	assert.equal(error.message.includes("\x1b"), false);
	assert.doesNotMatch(error.message, /https:|Bot secret|\n/);
	return true;
};
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const evidence = (actualBytes: number | null, actual: string | null) => ({
	expectedBytes: 5,
	actualBytes,
	expectedSha256Prefix: sha256("movie").slice(0, 8),
	actualSha256Prefix: actual === null ? null : sha256(actual).slice(0, 8),
});
const integrityFailure = (reason: string, details: object) => (error: unknown) => {
	assert.ok(error instanceof MediaVerificationError);
	assert.deepEqual(error.failure, { stage: "integrity", reason, ...details });
	assert.equal(error.message, formatReceiptFailure(receiptFailure(error)));
	assert.equal(error.message.includes("\x1b"), false);
	assert.doesNotMatch(error.message, /https:|Bot secret|\n|demo\.mp4|download\.mp4/);
	for (const [key, value] of Object.entries(details))
		assert.ok(error.message.includes(` ${key}=${value ?? "unavailable"}`), error.message);
	return true;
};

test("#75 T1: 受領検査は互換receiptと固定の失敗理由を返す", () => {
	const good = inspectReceipt(message, "1", "2");
	assert.deepEqual(good.receipt, normalizeReceipt(message, "1", "2"));
	assert.equal(good.receipt?.message_id, message.id);
	assert.equal(good.failure, undefined);
	for (const [raw, guild, expected, stage, reason] of [
		[undefined, "1", "2", "message", "missing"],
		[{ ...message, id: "bad" }, "1", "2", "message", "invalid"],
		[message, "1", "3", "channel", "mismatch"],
		[message, undefined, "2", "guild", "unavailable"],
		[{ ...message, attachments: [{}] }, "1", "2", "attachment", "mismatch"],
	] as const) {
		const result = inspectReceipt(raw, guild, expected);
		assert.deepEqual(result.failure, { stage, reason });
		assert.deepEqual(result.receipt, normalizeReceipt(raw, guild, expected));
	}
	assert.equal(inspectReceipt(message, undefined, "2").receipt?.link_error, "guild-unavailable");
});

test("#75 T4: 診断は組合せを許可し、外部の本文・余分な情報を表示しない", () => {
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
	assert.equal(
		formatReceiptFailure({ stage: "channel", reason: "mismatch" }),
		"stage=channel reason=mismatch 段階=チャンネル照合 理由=投稿先と応答先が一致しない",
	);
	const parsed = parseReceiptFailure({ stage: "guild", reason: "fetch-failed", secret: "Bot secret\nhttps://secret" });
	assert.deepEqual(parsed, { stage: "guild", reason: "fetch-failed" });
	assert.equal(
		formatReceiptFailure(parsed),
		"stage=guild reason=fetch-failed 段階=guild確認 理由=投稿先の情報を取得できない",
	);
	const extra = {
		...evidence(5, "other"),
		expectedSha256Prefix: "deadbeef\nhttps://secret",
		actualSha256Prefix: "Bot secret\x1b",
		expectedBytes: -1,
		actualBytes: Infinity,
	};
	assert.deepEqual(parseReceiptFailure({ stage: "integrity", reason: "mismatch", ...extra }), {
		stage: "integrity",
		reason: "mismatch",
	});
	for (const reason of [
		"source-changed",
		"content-length-mismatch",
		"body-too-large",
		"body-fingerprint-mismatch",
		"saved-fingerprint-mismatch",
	])
		assert.throws(() => parseReceiptFailure({ stage: "integrity", reason, ...extra }), failure("input", "invalid"));
	assert.equal(
		formatReceiptFailure({ stage: "integrity", reason: "body-fingerprint-mismatch", ...extra }),
		"stage=integrity reason=body-fingerprint-mismatch 段階=内容照合 理由=受信した本文のサイズまたはSHA-256が送信元と一致しない expectedBytes=unavailable actualBytes=unavailable expectedSha256Prefix=unavailable actualSha256Prefix=unavailable",
	);
});

test("#75 T3: 各境界の失敗を分類し、正常時は実ファイル全bytesが一致する", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-unit-"));
	const source = path.join(dir, "demo.mp4"),
		output = path.join(dir, "download.mp4");
	writeFileSync(source, "movie");
	const fp = await fingerprint(source);
	const receipt = normalizeReceipt(message, "1", "2");
	const ok = () => Promise.resolve(new Response("movie"));
	try {
		assert.equal((await verifyMedia(receipt, fp, source, output, ok)).verified, true);
		assert.deepEqual(readFileSync(output), readFileSync(source));
		await assert.rejects(verifyMedia(undefined, fp, source, output, ok), failure("message", "missing"));
		await assert.rejects(
			verifyMedia({ ...receipt, url: "bad" }, fp, source, output, ok),
			failure("message", "invalid"),
		);
		await assert.rejects(
			verifyMedia({ ...receipt, guild_id: null }, fp, source, output, ok),
			failure("guild", "unavailable"),
		);
		await assert.rejects(verifyMedia(receipt, {}, source, output, ok), failure("input", "invalid"));
		for (const attachments of [
			[],
			[message.attachments[0], message.attachments[0]],
			[{ ...message.attachments[0], size: 6 }],
		])
			await assert.rejects(
				verifyMedia({ ...receipt, attachments }, fp, source, output, ok),
				failure("attachment", "mismatch"),
			);
		for (const url of [
			"bad\nBot secret",
			"https://evil.test/attachments/x",
			"https://user@cdn.discordapp.com/attachments/x",
		])
			await assert.rejects(
				verifyMedia({ ...receipt, attachments: [{ ...message.attachments[0], url }] }, fp, source, output, ok),
				failure("attachment-url", "invalid"),
			);
		for (const fetcher of [
			() => Promise.reject(Error("https://secret?token=x\nBot secret\x1b")),
			() => Promise.resolve(new Response(null, { status: 204 })),
			() => Promise.resolve(new Response("", { status: 403 })),
			() =>
				Promise.resolve(
					new Response(
						new ReadableStream({
							start(c) {
								c.error(Error("Bot secret"));
							},
						}),
					),
				),
			() => new Promise<Response>(() => {}),
			() => Promise.resolve(new Response(new ReadableStream())),
		])
			await assert.rejects(verifyMedia(receipt, fp, source, output, fetcher, 10), failure("download", "failed"));
		const unexpected = new Response("movie");
		Object.defineProperty(unexpected, "headers", {
			get() {
				throw Error("https://secret?token=x\nBot secret");
			},
		});
		await assert.rejects(
			verifyMedia(receipt, fp, source, output, () => Promise.resolve(unexpected)),
			failure("verification", "unexpected"),
		);
		await assert.rejects(verifyMedia(receipt, fp, source, dir, ok), failure("input", "invalid"));
		await assert.rejects(verifyMedia(receipt, fp, `${dir}/missing`, output, ok), failure("input", "invalid"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#75 T1: 送信元のサイズ・SHA-256・ファイル名の差と再確認の位置を識別する", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-source-"));
	try {
		const source = path.join(dir, "demo.mp4");
		const renamed = path.join(dir, "renamed.mp4");
		const output = path.join(dir, "download.mp4");
		writeFileSync(source, "movie");
		writeFileSync(renamed, "movie");
		const fp = await fingerprint(source);
		const receipt = normalizeReceipt(message, "1", "2");
		const noFetch = () => assert.fail("不一致の送信元では取得しない");
		for (const saved of ["other", "longer"]) {
			writeFileSync(source, saved);
			await assert.rejects(
				verifyMedia(receipt, fp, source, output, noFetch),
				integrityFailure("source-changed", {
					...evidence(saved.length, saved),
					check: "before-fetch",
					filenameMatches: true,
				}),
			);
		}
		await assert.rejects(
			verifyMedia(receipt, fp, renamed, output, noFetch),
			integrityFailure("source-changed", { ...evidence(5, "movie"), check: "before-fetch", filenameMatches: false }),
		);
		assert.equal(existsSync(output), false);
		writeFileSync(source, "movie");
		await assert.rejects(
			verifyMedia(receipt, fp, source, output, () => {
				writeFileSync(source, "other");
				return Promise.resolve(new Response("movie"));
			}),
			integrityFailure("source-changed", { ...evidence(5, "other"), check: "after-fetch", filenameMatches: true }),
		);
		assert.equal(readFileSync(output, "utf8"), "movie");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#75 T1: EOF 後は短い本文と同サイズ別内容の実測 SHA-256 を表示し、保存先は読み直す", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-body-"));
	try {
		const source = path.join(dir, "demo.mp4");
		const output = path.join(dir, "download.mp4");
		writeFileSync(source, "movie");
		const fp = await fingerprint(source);
		const receipt = normalizeReceipt(message, "1", "2");
		for (const body of ["mov", "other"]) {
			await assert.rejects(
				verifyMedia(receipt, fp, source, output, () => Promise.resolve(new Response(body))),
				integrityFailure("body-fingerprint-mismatch", evidence(body.length, body)),
			);
			assert.equal(readFileSync(output, "utf8"), body);
		}
		let sent = false;
		const body = "movie";
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (sent) {
						assert.equal(readFileSync(output, "utf8"), body);
						writeFileSync(output, "other");
						controller.close();
					} else {
						sent = true;
						controller.enqueue(Buffer.from(body));
					}
				},
			},
			{ highWaterMark: 0 },
		);
		assert.equal(sha256(body), fp.sha256);
		await assert.rejects(
			verifyMedia(receipt, fp, source, output, () => Promise.resolve(new Response(stream))),
			integrityFailure("saved-fingerprint-mismatch", evidence(5, "other")),
		);
		assert.equal(readFileSync(output, "utf8"), "other");
		assert.equal(stream.locked, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#75 T4: CLIの不正JSONでもstdoutは空、stderrは秘密なしの1行", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-cli-"));
	try {
		const bad = path.join(dir, "bad.json");
		writeFileSync(bad, "https://secret?token=x\nBot secret\x1b");
		for (const args of [
			["verify", bad, bad, bad, bad],
			["webhook-normalize", bad, bad, "https://secret"],
		]) {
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

test("#75 T1/T2: stat と読取長の差は走査したファイルを示し、単独 fingerprint は従来の診断を返す", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-stat-"));
	try {
		const source = path.join(dir, "demo.mp4");
		const output = path.join(dir, "download.mp4");
		const receipt = path.join(dir, "receipt.json");
		const sent = path.join(dir, "fingerprint.json");
		writeFileSync(source, "movie");
		writeFileSync(receipt, JSON.stringify(normalizeReceipt(message, "1", "2")));
		writeFileSync(sent, JSON.stringify(await fingerprint(source)));
		const stub = `
			import fs from "node:fs/promises";
			import { syncBuiltinESMExports } from "node:module";
			const stat = fs.stat;
			fs.stat = async (...args) => {
				const s = await stat(...args);
				if (args[0] === process.env.STAT_TARGET) s.size++;
				return s;
			};
			const open = fs.open;
			fs.open = async (...args) => {
				const file = await open(...args);
				if (args[0] === process.env.CLOSE_TARGET) {
					const close = file.close.bind(file);
					let first = true;
					file.close = async () => {
						await close();
						if (first) {
							first = false;
							throw Error("https://secret?token=x");
						}
					};
				}
				return file;
			};
			syncBuiltinESMExports();
			globalThis.fetch = () => Promise.resolve(new Response(process.env.CDN_BODY ?? "movie"));
		`;
		const run = (args: string[], env: NodeJS.ProcessEnv) =>
			spawnSync(
				process.execPath,
				[`--import=data:text/javascript,${encodeURIComponent(stub)}`, "src/notification-receipt.ts", ...args],
				{ env: { ...process.env, ...env }, encoding: "utf8", timeout: 10000 },
			);
		const verify = ["verify", receipt, sent, source, output];
		for (const [args, env, diagnosis, fields] of [
			[["fingerprint", source], { STAT_TARGET: source }, "integrity reason=mismatch", ""],
			[
				verify,
				{ STAT_TARGET: source },
				"integrity reason=source-changed",
				"check=before-fetch filenameMatches=true observation=stat-read-size",
			],
			[verify, { STAT_TARGET: output }, "integrity reason=saved-fingerprint-mismatch", "observation=stat-read-size"],
			[verify, { CLOSE_TARGET: output }, "input reason=invalid", ""],
			[verify, { CLOSE_TARGET: output, CDN_BODY: "movie!" }, "integrity reason=body-too-large", ""],
		] as const) {
			const r = run([...args], env);
			assert.equal(r.status, 1, r.stderr);
			assert.equal(r.stdout, "");
			assert.match(r.stderr, new RegExp(`^receipt: stage=${diagnosis} `));
			assert.equal(r.stderr.trimEnd().split("\n").length, 1);
			assert.equal(r.stderr.includes("\x1b"), false);
			assert.doesNotMatch(r.stderr, /https:|token=|demo\.mp4|download\.mp4/);
			if (fields)
				assert.ok(
					r.stderr.includes(
						`expectedBytes=5 actualBytes=5 expectedSha256Prefix=${sha256("movie").slice(0, 8)} actualSha256Prefix=${sha256("movie").slice(0, 8)} ${fields}`,
					),
					r.stderr,
				);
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

test("#75 T3/T4: verify CLIもtyped診断を1行にし、streamのtimeoutでabortとlock解放を行う", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-verify-"));
	try {
		const source = path.join(dir, "demo.mp4"),
			output = path.join(dir, "download.mp4");
		writeFileSync(source, "movie");
		const fp = await fingerprint(source);
		const receipt = normalizeReceipt(message, "1", "2");
		const receiptFile = path.join(dir, "receipt.json"),
			fpFile = path.join(dir, "fingerprint.json");
		writeFileSync(fpFile, JSON.stringify(fp));
		for (const [raw, expected] of [
			[null, "message reason=missing"],
			[{ ...receipt, guild_id: null }, "guild reason=unavailable"],
			[
				{ ...receipt, attachments: [{ ...message.attachments[0], url: "https://secret?token=x\nBot secret" }] },
				"attachment-url reason=invalid",
			],
			[receipt, "download reason=failed"],
		] as const) {
			writeFileSync(receiptFile, JSON.stringify(raw));
			const r = spawnSync(
				process.execPath,
				["src/notification-receipt.ts", "verify", receiptFile, fpFile, source, output],
				{ encoding: "utf8", timeout: 10000 },
			);
			assert.equal(r.status, 1);
			assert.equal(r.stdout, "");
			assert.ok(r.stderr.includes(`stage=${expected}`), r.stderr);
			assert.equal(r.stderr.trim().split("\n").length, 1);
			assert.doesNotMatch(r.stderr, /https:|Bot secret|token=| at /);
		}
		let signal: AbortSignal | null | undefined,
			pulls = 0,
			cancelled = false;
		const timeoutMs = 10;
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const stream = new ReadableStream(
			{
				pull() {
					pulls++;
					// 実際の本文読み取りが始まった時点で期限を進め、open の処理時間に依存させない。
					t.mock.timers.tick(timeoutMs);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		await assert.rejects(
			verifyMedia(
				receipt,
				fp,
				source,
				output,
				(_url, init) => {
					signal = init?.signal;
					return Promise.resolve(new Response(stream));
				},
				timeoutMs,
			),
			failure("download", "failed"),
		);
		assert.equal(pulls, 1);
		assert.equal(signal?.aborted, true);
		assert.equal(cancelled, true);
		assert.equal(stream.locked, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("#75 T1/T2: ヘッダーを数値だけで報告し、本文の上限超過では次チャンクを取得しない", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle75-cancel-"));
	try {
		const source = path.join(dir, "demo.mp4"),
			output = path.join(dir, "download.mp4");
		writeFileSync(source, "movie");
		const fp = await fingerprint(source),
			receipt = normalizeReceipt(message, "1", "2");
		for (const [header, actualBytes] of [
			["4", 4],
			["6", 6],
			["0006", 6],
			["9007199254740991", Number.MAX_SAFE_INTEGER],
			["9007199254740992", null],
			["-1", null],
			["Bot secret https://secret?signature=secret", null],
		] as const) {
			let cancelled = false;
			const body = new ReadableStream(
				{
					pull() {
						assert.fail("ヘッダーが不一致なら本文を読まない");
					},
					cancel() {
						cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			await assert.rejects(
				verifyMedia(receipt, fp, source, output, () =>
					Promise.resolve(new Response(body, { headers: { "content-length": header } })),
				),
				integrityFailure("content-length-mismatch", {
					...evidence(actualBytes, null),
					lengthState: actualBytes === null ? "invalid" : "valid",
				}),
			);
			assert.equal(cancelled, true);
			assert.equal(existsSync(output), false);
		}
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(c) {
					pulls++;
					assert.ok(pulls <= 2);
					c.enqueue(Buffer.from(pulls === 1 ? "mov" : "ie!"));
				},
				cancel() {
					cancelled = true;
					throw Error("https://secret?token=x");
				},
			},
			{ highWaterMark: 0 },
		);
		await assert.rejects(
			verifyMedia(receipt, fp, source, output, () => Promise.resolve(new Response(body))),
			integrityFailure("body-too-large", { ...evidence(6, null), bodyComplete: false }),
		);
		assert.equal(pulls, 2);
		assert.equal(cancelled, true);
		assert.equal(body.locked, false);
		assert.equal(readFileSync(output, "utf8"), "mov");
		assert.equal(
			(
				await verifyMedia(receipt, fp, source, output, () =>
					Promise.resolve(new Response("movie", { headers: { "content-length": "0005" } })),
				)
			).verified,
			true,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
