import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Rest } from "../src/rest.ts";

test("REST: multipartの実bytesとMessage保持、channel GET、429を1回だけ再試行", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "dle-rest-"));
	const file = path.join(dir, "demo.mp4");
	writeFileSync(file, "movie");
	let calls = 0;
	const sleeps: number[] = [];
	const message = {
		id: "123",
		channel_id: "456",
		attachments: [
			{ id: "789", filename: "demo.mp4", size: 5, url: "https://cdn.discordapp.com/attachments/456/789/demo.mp4" },
		],
	};
	const rest = new Rest({
		token: "fake",
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		fetchImpl: async (url, init) => {
			calls++;
			if (calls === 1) return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
			if (String(url).endsWith("/messages")) {
				assert.ok(init?.body instanceof FormData);
				assert.equal(await (init.body.get("files[0]") as Blob).text(), "movie");
				assert.deepEqual(JSON.parse(String(init.body.get("payload_json"))).allowed_mentions, { parse: [] });
				return Response.json(message);
			}
			assert.equal(init?.method, "GET");
			return Response.json({ id: "456", guild_id: "900", type: 0 });
		},
	});
	try {
		assert.deepEqual(await rest.sendMessage("456", { content: "text", files: [file] }), message);
		assert.equal((await rest.channel("456")).guild_id, "900");
		assert.deepEqual(sleeps, [10]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("REST: 印の絵文字を URL エンコードして PUT し、失敗しても次のリクエストは進む", async () => {
	const seen: { url: string; method?: string }[] = [];
	const statuses = [204, 403, 204];
	const rest = new Rest({
		token: "fake",
		sleep: async () => {},
		fetchImpl: async (url, init) => {
			seen.push({ url: String(url), method: init?.method });
			return new Response(null, { status: statuses[seen.length - 1] });
		},
	});
	await rest.react("900", "123", "✅");
	await assert.rejects(rest.react("900", "123", "☑️"));
	await rest.react("900", "123", "☑️");
	assert.deepEqual(
		seen.map((s) => [s.method, s.url.split("/channels/")[1]]),
		[
			["PUT", `900/messages/123/reactions/${encodeURIComponent("✅")}/@me`],
			["PUT", `900/messages/123/reactions/${encodeURIComponent("☑️")}/@me`],
			["PUT", `900/messages/123/reactions/${encodeURIComponent("☑️")}/@me`],
		],
	);
});

test("REST 回収用 GET: Date・429 の待ち・不正な JSON を返し、リダイレクトとキャッシュを許さない", async () => {
	const seen: RequestInit[] = [];
	const rest = new Rest({
		token: "fake",
		fetchImpl: async (_url, init) => {
			seen.push(init ?? {});
			const n = seen.length;
			if (n === 1)
				return new Response(JSON.stringify([{ id: "1" }]), {
					status: 200,
					headers: { date: "Sat, 05 Dec 2026 12:00:00 GMT" },
				});
			if (n === 2) return new Response(JSON.stringify({ retry_after: 0.5, global: true }), { status: 429 });
			return new Response("<html>", { status: 200 });
		},
	});
	const opts = { signal: new AbortController().signal, timeoutMs: 1000 };
	const a = await rest.recoveryGet("/channels/1/messages?limit=100", opts);
	assert.equal(a.date, "Sat, 05 Dec 2026 12:00:00 GMT");
	assert.deepEqual(a.body, [{ id: "1" }]);
	const b = await rest.recoveryGet("/x", opts);
	assert.deepEqual([b.status, b.retryAfter, b.global], [429, 0.5, true]);
	const c = await rest.recoveryGet("/x", opts);
	assert.equal(c.bodyError, "json");
	assert.ok(seen.every((i) => i.method === "GET" && i.redirect === "error" && i.cache === "no-store"));
});

test("REST 回収用 GET: signal を無視する fetch でも期限と abort で待機を解放し、2 MiB 超は読まない", async () => {
	const hang = new Rest({ token: "fake", fetchImpl: () => new Promise<Response>(() => {}) });
	await assert.rejects(hang.recoveryGet("/x", { signal: new AbortController().signal, timeoutMs: 20 }));
	const ctrl = new AbortController();
	const pending = hang.recoveryGet("/x", { signal: ctrl.signal, timeoutMs: 10_000 });
	ctrl.abort();
	await assert.rejects(pending);
	const big = new Rest({
		token: "fake",
		fetchImpl: async () => new Response(`[${"0,".repeat(1_100_000)}0]`, { status: 200 }),
	});
	const r = await big.recoveryGet("/x", { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(r.bodyError, "size");
});
