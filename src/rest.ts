// Discord REST API の最小クライアント（送信・編集・ピン留め・リアクション・疎通確認）。
// 送信は1本の列に並べて順番に出す（チャンネルあたりの送信制限に当たりにくくするため）。
// 429 は retry_after だけ待って1回やり直す。それ以外の失敗は呼び出し側に返す。

import { readFile } from "node:fs/promises";
import path from "node:path";

const API = "https://discord.com/api/v10";

export interface SendInput {
	content: string;
	replyTo?: string;
	files?: string[];
}

export interface DiscordSentMessage {
	id: string;
	channel_id?: string;
	attachments?: import("./notification-receipt.ts").DiscordAttachment[];
}
export interface DiscordChannel {
	id: string;
	type?: number;
	name?: string | null;
	guild_id?: string;
}

export interface DiscordApi {
	channel(channelId: string): Promise<DiscordChannel>;
	sendMessage(channelId: string, input: SendInput): Promise<DiscordSentMessage>;
	editMessage(channelId: string, messageId: string, content: string): Promise<unknown>;
	pin(channelId: string, messageId: string): Promise<unknown>;
	react(channelId: string, messageId: string, emoji: string): Promise<unknown>;
}

/** 回収専用の GET の結果。失敗の分類は呼び出し側（discord-recovery）が行う */
export interface RecoveryResponse {
	status: number;
	date: string | null;
	age: string | null;
	/** 429 の待ち秒（Retry-After ヘッダーか retry_after）。不正値は NaN */
	retryAfter: number | null;
	global: boolean;
	body: unknown;
	/** 2xx なのに本文を JSON として読めない / 大きすぎる */
	bodyError?: "json" | "size";
}

/** 回収用の GET。送信キューとは独立で、期限・abort を持つ（既存の送信 API とは待機を共有しない） */
export interface RecoveryApi {
	recoveryGet(route: string, opts: { signal: AbortSignal; timeoutMs: number }): Promise<RecoveryResponse>;
}

const MAX_RECOVERY_BODY = 2 * 1024 * 1024;

export class Rest implements DiscordApi, RecoveryApi {
	private token: string;
	private fetchImpl: typeof fetch;
	private sleep: (ms: number) => Promise<void>;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(opts: { token: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }) {
		this.token = opts.token;
		this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
		this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.queue.then(fn, fn);
		this.queue = run.catch(() => {});
		return run;
	}

	async request(
		method: string,
		route: string,
		body?: { json?: unknown; form?: FormData },
		retried = false,
	): Promise<unknown> {
		const headers: Record<string, string> = {
			Authorization: `Bot ${this.token}`,
			"User-Agent": "DiscordBot (discord-loop-engine, 0.1)",
		};
		let payload: string | FormData | undefined;
		if (body?.form) {
			payload = body.form;
		} else if (body?.json !== undefined) {
			headers["Content-Type"] = "application/json";
			payload = JSON.stringify(body.json);
		}
		const res = await this.fetchImpl(`${API}${route}`, { method, headers, body: payload });
		if (res.status === 429 && !retried) {
			const data = (await res.json().catch(() => ({}))) as { retry_after?: number };
			await this.sleep(Math.ceil((data.retry_after ?? 1) * 1000));
			return this.request(method, route, body, true);
		}
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(`Discord API ${method} ${route} → ${res.status} ${text.slice(0, 200)}`);
		}
		return res.status === 204 ? null : res.json();
	}

	sendMessage(channelId: string, { content, replyTo, files = [] }: SendInput): Promise<DiscordSentMessage> {
		return this.enqueue(async () => {
			const payload: Record<string, unknown> = { content, allowed_mentions: { parse: [] } };
			if (replyTo) payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
			if (files.length === 0) {
				return (await this.request("POST", `/channels/${channelId}/messages`, { json: payload })) as DiscordSentMessage;
			}
			const form = new FormData();
			form.append("payload_json", JSON.stringify(payload));
			for (const [i, file] of files.entries()) {
				form.append(`files[${i}]`, new Blob([new Uint8Array(await readFile(file))]), path.basename(file));
			}
			return (await this.request("POST", `/channels/${channelId}/messages`, { form })) as DiscordSentMessage;
		});
	}

	editMessage(channelId: string, messageId: string, content: string) {
		return this.enqueue(() =>
			this.request("PATCH", `/channels/${channelId}/messages/${messageId}`, { json: { content } }),
		);
	}

	pin(channelId: string, messageId: string) {
		return this.enqueue(() => this.request("PUT", `/channels/${channelId}/pins/${messageId}`));
	}

	react(channelId: string, messageId: string, emoji: string) {
		return this.enqueue(() =>
			this.request("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`),
		);
	}

	me() {
		return this.request("GET", "/users/@me") as Promise<{ id: string; username: string }>;
	}

	channel(channelId: string) {
		return this.request("GET", `/channels/${channelId}`) as Promise<DiscordChannel>;
	}

	async recoveryGet(route: string, opts: { signal: AbortSignal; timeoutMs: number }): Promise<RecoveryResponse> {
		const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]);
		// fetch が signal を無視しても待機を解放するため、abort との競走にする
		const aborted = new Promise<never>((_, reject) => {
			const fail = () => reject(signal.reason ?? new Error("aborted"));
			if (signal.aborted) fail();
			else signal.addEventListener("abort", fail, { once: true });
		});
		aborted.catch(() => {});
		const work = async (): Promise<RecoveryResponse> => {
			const res = await this.fetchImpl(`${API}${route}`, {
				method: "GET",
				headers: { Authorization: `Bot ${this.token}`, "User-Agent": "DiscordBot (discord-loop-engine, 0.1)" },
				cache: "no-store",
				redirect: "error",
				signal,
			});
			let text = "";
			let bodyError: RecoveryResponse["bodyError"];
			const len = Number(res.headers.get("content-length"));
			if (Number.isFinite(len) && len > MAX_RECOVERY_BODY) {
				bodyError = "size";
				await res.body?.cancel().catch(() => {});
			} else if (res.body) {
				const reader = res.body.getReader();
				const chunks: Uint8Array[] = [];
				let total = 0;
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					total += value.byteLength;
					if (total > MAX_RECOVERY_BODY) {
						bodyError = "size";
						await reader.cancel().catch(() => {});
						break;
					}
					chunks.push(value);
				}
				if (!bodyError) text = Buffer.concat(chunks).toString("utf8");
			}
			let body: unknown = null;
			if (!bodyError && text) {
				try {
					body = JSON.parse(text);
				} catch {
					if (res.ok) bodyError = "json";
				}
			}
			let retryAfter: number | null = null;
			if (res.status === 429) {
				const h = res.headers.get("retry-after");
				const b = body as { retry_after?: unknown } | null;
				const v = h !== null ? Number(h) : typeof b?.retry_after === "number" ? b.retry_after : Number.NaN;
				retryAfter = v;
			}
			const globalBody = (body as { global?: unknown } | null)?.global === true;
			return {
				status: res.status,
				date: res.headers.get("date"),
				age: res.headers.get("age"),
				retryAfter,
				global: res.headers.get("x-ratelimit-global") !== null || globalBody,
				body,
				...(bodyError ? { bodyError } : {}),
			};
		};
		return Promise.race([work(), aborted]);
	}
}
