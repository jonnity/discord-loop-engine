// 投稿応答を境界で検査し、送信した動画の添付（ファイル名と content-type）を照合する。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Discord の生の応答の添付（rest.ts が使う）。判定には使わない。
export interface DiscordAttachment {
	id: string;
	filename: string;
	size: number;
	url: string;
	content_type?: string;
}
// 判定に使う項目だけを取り込む。size と署名付き url は判定に使わず、receipt.json にも残さない。
export interface ReceiptAttachment {
	id: string;
	filename: string;
	content_type: string | null;
}
export interface DiscordReceipt {
	guild_id: string | null;
	channel_id: string;
	message_id: string;
	url: string | null;
	attachments: ReceiptAttachment[];
	link_error?: "guild-unavailable";
}
export interface VerifiedAttachment {
	filename: string;
	contentType: "video/mp4";
	verified: true;
}
export function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
export function snowflake(value: unknown): value is string {
	return typeof value === "string" && /^[1-9][0-9]*$/.test(value);
}
// 外部（engine の discord_error）から受け取れる組合せ。
export type ReceiptFailure =
	| { stage: "message"; reason: "missing" | "invalid" }
	| { stage: "channel"; reason: "mismatch" | "metadata-mismatch" }
	| { stage: "guild"; reason: "fetch-failed" | "unavailable" }
	| { stage: "attachment"; reason: "invalid" }
	| { stage: "input"; reason: "invalid" }
	| { stage: "verification"; reason: "unexpected" };
// 判定に使った項目の期待値と実測値。verifyAttachment だけが作り、外部入力からは作れない。
export interface AttachmentEvidence {
	expectedFilename: string;
	actualFilename: string | null;
	expectedContentType: "video/mp4";
	actualContentType: string | null;
	attachmentCount: number;
}
export type AttachmentFailure = {
	stage: "attachment";
	reason: "missing" | "filename-mismatch" | "content-type-mismatch";
} & AttachmentEvidence;
type MediaFailure = ReceiptFailure | AttachmentFailure;
export type ReceiptInspection =
	| { receipt: DiscordReceipt; failure?: ReceiptFailure }
	| { receipt?: undefined; failure: ReceiptFailure };
const descriptions = [
	["message", "missing", "投稿応答", "動画の受領情報がない"],
	["message", "invalid", "投稿応答", "形式が不正"],
	["channel", "mismatch", "チャンネル照合", "投稿先と応答先が一致しない"],
	["channel", "metadata-mismatch", "チャンネル照合", "GETの応答IDが期待するチャンネルIDと一致しない"],
	["guild", "fetch-failed", "guild確認", "投稿先の情報を取得できない"],
	["guild", "unavailable", "guild確認", "サーバーIDがない"],
	["attachment", "invalid", "添付照合", "添付の形式が不正"],
	["input", "invalid", "照合入力", "入力の形式が不正"],
	["verification", "unexpected", "添付照合", "予期しない処理失敗"],
] as const;
// 証拠つきの理由。外部の discord_error には許可しない（descriptions に入れない）。
const attachmentDescriptions = {
	missing: "投稿に添付がない",
	"filename-mismatch": "ファイル名が一致する添付がない",
	"content-type-mismatch": "添付のcontent-typeがvideo/mp4でない",
} satisfies Record<AttachmentFailure["reason"], string>;
// 外部入力（Discord の応答）の文字を診断へ素通しさせない。合わなければ unavailable。
function filenameForDiagnostic(value: string | null): string {
	return value !== null && /^[A-Za-z0-9._-]{1,128}$/.test(value) ? value : "unavailable";
}
const mediaType = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
function contentTypeForDiagnostic(value: string | null): string {
	return value !== null && mediaType.test(value) ? value : "unavailable";
}
export function formatReceiptFailure(failure: MediaFailure): string {
	if (
		failure.stage === "attachment" &&
		failure.reason !== "invalid" &&
		Object.hasOwn(attachmentDescriptions, failure.reason)
	) {
		const count =
			Number.isSafeInteger(failure.attachmentCount) && failure.attachmentCount >= 0 ? failure.attachmentCount : 0;
		return `stage=attachment reason=${failure.reason} 段階=添付照合 理由=${attachmentDescriptions[failure.reason]} expectedFilename=${filenameForDiagnostic(failure.expectedFilename)} actualFilename=${filenameForDiagnostic(failure.actualFilename)} expectedContentType=video/mp4 actualContentType=${contentTypeForDiagnostic(failure.actualContentType)} attachmentCount=${count}`;
	}
	const row = descriptions.find(([stage, reason]) => stage === failure.stage && reason === failure.reason);
	if (!row) return formatReceiptFailure({ stage: "verification", reason: "unexpected" });
	return `stage=${row[0]} reason=${row[1]} 段階=${row[2]} 理由=${row[3]}`;
}
export class MediaVerificationError extends Error {
	readonly failure: MediaFailure;
	constructor(failure: MediaFailure) {
		super(formatReceiptFailure(failure));
		this.failure = failure;
	}
}
export function parseReceiptFailure(raw: unknown): ReceiptFailure {
	const value = object(raw);
	if (!descriptions.some(([stage, reason]) => stage === value.stage && reason === value.reason))
		throw new MediaVerificationError({ stage: "input", reason: "invalid" });
	return { stage: value.stage, reason: value.reason } as ReceiptFailure;
}
export function receiptFailure(error: unknown): MediaFailure {
	return error instanceof MediaVerificationError ? error.failure : { stage: "verification", reason: "unexpected" };
}
async function boundary<T>(failure: ReceiptFailure, operation: () => T | Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof MediaVerificationError) throw error;
		throw new MediaVerificationError(failure);
	}
}
export function inspectReceipt(message: unknown, guild: unknown, expectedChannel: string): ReceiptInspection {
	const m = object(message);
	if (message === undefined || message === null) return { failure: { stage: "message", reason: "missing" } };
	if (!snowflake(m.id) || !snowflake(m.channel_id)) return { failure: { stage: "message", reason: "invalid" } };
	if (m.channel_id !== expectedChannel) return { failure: { stage: "channel", reason: "mismatch" } };
	if (!Array.isArray(m.attachments)) return { failure: { stage: "message", reason: "invalid" } };
	const attachments: ReceiptAttachment[] = [];
	for (const raw of m.attachments) {
		const a = object(raw);
		if (!snowflake(a.id) || typeof a.filename !== "string")
			return { failure: { stage: "attachment", reason: "invalid" } };
		attachments.push({
			id: a.id,
			filename: a.filename,
			content_type: typeof a.content_type === "string" ? a.content_type : null,
		});
	}
	const guild_id = snowflake(guild) ? guild : null;
	return {
		receipt: {
			guild_id,
			channel_id: m.channel_id,
			message_id: m.id,
			url: guild_id ? `https://discord.com/channels/${guild_id}/${m.channel_id}/${m.id}` : null,
			attachments,
			...(!guild_id ? { link_error: "guild-unavailable" as const } : {}),
		},
		...(!guild_id ? { failure: { stage: "guild", reason: "unavailable" } as const } : {}),
	};
}
export function normalizeReceipt(
	message: unknown,
	guild: unknown,
	expectedChannel: string,
): DiscordReceipt | undefined {
	return inspectReceipt(message, guild, expectedChannel).receipt;
}
export function webhookTarget(raw: string) {
	const url = new URL(raw);
	if (url.protocol !== "https:" || url.username || url.password || url.hash) throw Error("webhook URL が不正です");
	const meta = new URL(url);
	meta.search = "";
	url.searchParams.set("wait", "true");
	return { post: url.href, meta: meta.href, thread: url.searchParams.get("thread_id") };
}
// 判定は投稿応答の添付のファイル名と content-type だけで行う。Discord は MP4 のメタデータを
// 書き換えてバイト列・サイズを変えるため、サイズ・内容・取得し直しの比較はしない。
export function verifyAttachment(raw: unknown, expectedFilename: unknown): VerifiedAttachment {
	const r = object(raw);
	if (raw === undefined || raw === null) throw new MediaVerificationError({ stage: "message", reason: "missing" });
	if (!snowflake(r.guild_id)) throw new MediaVerificationError({ stage: "guild", reason: "unavailable" });
	if (
		!snowflake(r.channel_id) ||
		!snowflake(r.message_id) ||
		r.url !== `https://discord.com/channels/${r.guild_id}/${r.channel_id}/${r.message_id}` ||
		!Array.isArray(r.attachments)
	)
		throw new MediaVerificationError({ stage: "message", reason: "invalid" });
	if (typeof expectedFilename !== "string" || expectedFilename === "")
		throw new MediaVerificationError({ stage: "input", reason: "invalid" });
	const attachments = r.attachments.map(object);
	const normalized = (a: Record<string, unknown>) =>
		typeof a.content_type === "string" ? (a.content_type.split(";")[0] ?? "").trim().toLowerCase() : null;
	const text = (v: unknown) => (typeof v === "string" ? v : null);
	const evidence = (first: Record<string, unknown> | undefined): AttachmentEvidence => ({
		expectedFilename,
		actualFilename: first ? text(first.filename) : null,
		expectedContentType: "video/mp4",
		actualContentType: first ? normalized(first) : null,
		attachmentCount: attachments.length,
	});
	if (attachments.length === 0)
		throw new MediaVerificationError({ stage: "attachment", reason: "missing", ...evidence(undefined) });
	const named = attachments.filter((a) => a.filename === expectedFilename);
	if (named.length === 0)
		throw new MediaVerificationError({ stage: "attachment", reason: "filename-mismatch", ...evidence(attachments[0]) });
	if (!named.some((a) => normalized(a) === "video/mp4"))
		throw new MediaVerificationError({ stage: "attachment", reason: "content-type-mismatch", ...evidence(named[0]) });
	return { filename: expectedFilename, contentType: "video/mp4", verified: true };
}
async function main() {
	const [cmd, first = "", second = "", third = ""] = process.argv.slice(2);
	let result: unknown;
	if (cmd === "target") result = webhookTarget(first);
	else if (cmd === "webhook-normalize") {
		const m = JSON.parse(await readFile(first, "utf8")),
			meta = object(JSON.parse(await readFile(second, "utf8")));
		const target = webhookTarget(third);
		const inspected = inspectReceipt(
			m,
			meta.guild_id,
			snowflake(meta.channel_id) ? (target.thread ?? meta.channel_id) : "",
		);
		// shell が metadata 取得失敗を空にするため、HTTP の失敗理由までは推測しない。
		const failure =
			inspected.failure?.stage === "channel" && !snowflake(meta.channel_id) && !snowflake(meta.guild_id)
				? ({ stage: "guild", reason: "unavailable" } as const)
				: inspected.failure;
		result = {
			status: "posted",
			source: "webhook",
			attention: null,
			message_id: object(m).id ?? null,
			discord: inspected.receipt,
			...(failure ? { discord_error: failure } : {}),
		};
	} else throw Error("不明なコマンド");
	console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
	boundary({ stage: "input", reason: "invalid" }, main).catch((error: unknown) => {
		console.error(
			`receipt: ${formatReceiptFailure(receiptFailure(error))}。動画の添付の確認に失敗したため承認依頼は未完了です`,
		);
		process.exitCode = 1;
	});
