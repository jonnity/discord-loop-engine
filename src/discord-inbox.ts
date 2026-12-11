// 停止中の Discord 投稿を回収するための「前回受け取った位置」と受信記録の保存先（discord-inbox.json）。
// 書くのは engine だけ。位置・受信済み ID・回収で配送した ID を同じ新版にまとめ、rename で原子的に確定する。
// ホストの時計は使わない。時刻はすべて Discord の Snowflake と HTTP Date から取る。

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

export type Snowflake = string;
export type Position = { kind: "unseeded" } | { kind: "time"; fromMs: number };
export interface Stream {
	kind: "guild" | "dm";
	dmUserId?: Snowflake;
	/** 走査の保存下限。更新は常に max で単調。advancing でない間は動かない */
	resumeAt: Position;
}
export interface SeenEntry {
	ms: number;
	ch: Snowflake;
	/** 枠外として通知した投稿。まだ窓口へ配送していない（Gateway で届けば通常配送する） */
	skip?: true;
}
export interface RecoveredEntry {
	id: Snowflake;
	ms: number;
	ch: Snowflake;
}
export interface DiscordInboxV1 {
	version: 1;
	lastDiscordDateMs: number | null;
	streams: Record<Snowflake, Stream>;
	seen: Record<Snowflake, SeenEntry>;
	recovered: RecoveredEntry[];
	/** 設定から外れたストリームの回収済み投稿時刻。50件の枠の数えだけに使う */
	removedRecoveryMs: number[];
}

export const DISCORD_EPOCH = 1420070400000n;
const MAX_U64 = (1n << 64n) - 1n;

export function isSnowflake(s: unknown): s is Snowflake {
	return typeof s === "string" && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= MAX_U64;
}
/** 投稿ミリ秒（Discord の時刻）。ID は BigInt で扱い、浮動小数点で隣接 ID を失わない */
export function snowMs(id: Snowflake): number {
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}
/** 投稿ミリ秒が ms の最大の Snowflake（境界 ID） */
export function maxIdAtMs(ms: number): Snowflake {
	return String(((BigInt(ms) - DISCORD_EPOCH) << 22n) | 0x3fffffn);
}
export function cmpId(a: Snowflake, b: Snowflake): number {
	const x = BigInt(a);
	const y = BigInt(b);
	return x < y ? -1 : x > y ? 1 : 0;
}
export const maxId = (a: Snowflake, b: Snowflake) => (cmpId(a, b) >= 0 ? a : b);
export const minId = (a: Snowflake, b: Snowflake) => (cmpId(a, b) <= 0 ? a : b);

export function emptyInbox(): DiscordInboxV1 {
	return { version: 1, lastDiscordDateMs: null, streams: {}, seen: {}, recovered: [], removedRecoveryMs: [] };
}

const isMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 2 ** 53;
const rec = (v: unknown): Record<string, unknown> | null =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** 読み込んだ JSON の検証。違反は破損と同じ扱い（呼び出し側が元ファイルを保持して回収を保留する） */
export function parseInbox(text: string): DiscordInboxV1 {
	const o = rec(JSON.parse(text));
	if (!o || o.version !== 1) throw new Error("未知の版");
	if (o.lastDiscordDateMs !== null && !isMs(o.lastDiscordDateMs)) throw new Error("lastDiscordDateMs が不正");
	const streamsRaw = rec(o.streams);
	const seenRaw = rec(o.seen);
	if (!streamsRaw || !seenRaw || !Array.isArray(o.recovered) || !Array.isArray(o.removedRecoveryMs))
		throw new Error("形式が不正");
	const out = emptyInbox();
	out.lastDiscordDateMs = o.lastDiscordDateMs as number | null;
	for (const [ch, sv] of Object.entries(streamsRaw)) {
		const s = rec(sv);
		if (!isSnowflake(ch) || !s) throw new Error("stream が不正");
		if (s.kind !== "guild" && s.kind !== "dm") throw new Error("stream.kind が不正");
		if ((s.kind === "dm") !== (s.dmUserId !== undefined)) throw new Error("DM 情報が片側だけ");
		if (s.dmUserId !== undefined && !isSnowflake(s.dmUserId)) throw new Error("dmUserId が不正");
		const p = rec(s.resumeAt);
		let resumeAt: Position;
		if (p?.kind === "unseeded") resumeAt = { kind: "unseeded" };
		else if (p?.kind === "time" && isMs(p.fromMs)) resumeAt = { kind: "time", fromMs: p.fromMs };
		else throw new Error("resumeAt が不正");
		out.streams[ch] = {
			kind: s.kind,
			...(typeof s.dmUserId === "string" ? { dmUserId: s.dmUserId } : {}),
			resumeAt,
		};
	}
	for (const [id, ev] of Object.entries(seenRaw)) {
		const e = rec(ev);
		if (!isSnowflake(id) || !e || !isMs(e.ms) || !isSnowflake(e.ch)) throw new Error("seen が不正");
		if (e.skip !== undefined && e.skip !== true) throw new Error("skip が不正");
		const st = out.streams[e.ch];
		if (!st) throw new Error("seen の ch が streams に無い");
		if (e.ms !== snowMs(id)) throw new Error("seen の ms が ID と違う");
		if (st.resumeAt.kind === "unseeded") throw new Error("unseeded に seen がある");
		if (e.ms < st.resumeAt.fromMs) throw new Error("seen が resumeAt より古い");
		out.seen[id] = { ms: e.ms, ch: e.ch, ...(e.skip === true ? { skip: true as const } : {}) };
	}
	const ids = new Set<string>();
	for (const rv of o.recovered) {
		const e = rec(rv);
		if (!e || !isSnowflake(e.id) || !isMs(e.ms) || !isSnowflake(e.ch)) throw new Error("recovered が不正");
		if (!out.streams[e.ch]) throw new Error("recovered の ch が streams に無い");
		if (e.ms !== snowMs(e.id)) throw new Error("recovered の ms が ID と違う");
		if (ids.has(e.id) || out.seen[e.id]) throw new Error("recovered の ID が重複");
		ids.add(e.id);
		out.recovered.push({ id: e.id, ms: e.ms, ch: e.ch });
	}
	for (const t of o.removedRecoveryMs) {
		if (!isMs(t)) throw new Error("removedRecoveryMs が不正");
		out.removedRecoveryMs.push(t);
	}
	return out;
}

async function atomicWrite(file: string, text: string) {
	const dir = path.dirname(file);
	const tmp = path.join(dir, `.discord-inbox.${process.pid}.${randomUUID()}.tmp`);
	const fh = await open(tmp, "wx", 0o600);
	try {
		await fh.writeFile(text);
		await fh.sync();
	} finally {
		await fh.close();
	}
	try {
		await rename(tmp, file);
	} catch (e) {
		await rm(tmp, { force: true });
		throw e;
	}
	try {
		const d = await open(dir, "r");
		try {
			await d.sync();
		} finally {
			await d.close();
		}
	} catch {
		// ディレクトリの fsync に対応しない環境では rename までで確定とする
	}
}

export class InboxStore {
	state: DiscordInboxV1;
	/** false のときはディスクに書かない（破損・未知版など。元ファイルは保持する）。メモリ上の重複排除だけで続ける */
	persistent: boolean;
	/** 読み込めなかった理由（persistent=false のとき） */
	loadError: string | null = null;
	/** 位置を進めてよいチャンネル（メモリだけ）。READY ごとに空にする */
	advancing = new Set<Snowflake>();
	/** この READY 以後に Gateway で受領した最大 ID（メモリだけ） */
	sessionMax = new Map<Snowflake, Snowflake>();
	private file: string;
	private chain: Promise<unknown> = Promise.resolve();
	private log: (m: string) => void;

	private constructor(file: string, state: DiscordInboxV1, persistent: boolean, log: (m: string) => void) {
		this.file = file;
		this.state = state;
		this.persistent = persistent;
		this.log = log;
	}

	static async open(file: string, log: (m: string) => void = () => {}): Promise<InboxStore> {
		mkdirSync(path.dirname(file), { recursive: true });
		let text: string;
		try {
			text = await readFile(file, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return new InboxStore(file, emptyInbox(), true, log);
			const s = new InboxStore(file, emptyInbox(), false, log);
			s.loadError = `読み込めません（${(e as NodeJS.ErrnoException).code ?? "error"}）`;
			return s;
		}
		try {
			return new InboxStore(file, parseInbox(text), true, log);
		} catch (e) {
			const s = new InboxStore(file, emptyInbox(), false, log);
			s.loadError = `破損または未知の形式です（${(e as Error).message}）`;
			return s;
		}
	}

	/** 現在のメモリ状態を1回の rename で確定する。書込みは直列。失敗は false（旧版が残る） */
	persist(): Promise<boolean> {
		if (!this.persistent) return Promise.resolve(false);
		const run = async () => {
			try {
				await atomicWrite(this.file, `${JSON.stringify(this.state)}\n`);
				return true;
			} catch (e) {
				this.log(`engine: 受信記録を保存できません ${(e as Error).message}`);
				return false;
			}
		};
		const p = this.chain.then(run, run);
		this.chain = p;
		return p;
	}

	/** 保存下限（ミリ秒）。unseeded は null */
	floorOf(ch: Snowflake): number | null {
		const s = this.state.streams[ch];
		return s?.resumeAt.kind === "time" ? s.resumeAt.fromMs : null;
	}

	/** 位置を max で進め、ms < 位置 の seen を削る */
	raise(ch: Snowflake, ms: number) {
		const s = this.state.streams[ch];
		if (!s) return;
		const cur = s.resumeAt.kind === "time" ? s.resumeAt.fromMs : -1;
		if (ms <= cur) return;
		s.resumeAt = { kind: "time", fromMs: ms };
		for (const [id, e] of Object.entries(this.state.seen)) if (e.ch === ch && e.ms < ms) delete this.state.seen[id];
	}

	/** 回収で配送した投稿か、通常受信済みか（走査の候補から除く判定。skip の要素も受信済みとみなす） */
	received(id: Snowflake): boolean {
		return this.state.seen[id] !== undefined || this.state.recovered.some((r) => r.id === id);
	}

	/**
	 * Gateway の受信。窓口へ配送してよいか（deliver）か、既に届けた投稿か（dup）を、同期で決めて状態に入れる。
	 * 呼び出し側は、この後 persist() してから配送する。
	 */
	receive(m: { id: string; channel_id: string; guild_id?: string; author?: { id: string } }): "deliver" | "dup" {
		const { id, channel_id: ch } = m;
		if (!isSnowflake(id) || !isSnowflake(ch)) return "deliver";
		const ms = snowMs(id);
		let st = this.state.streams[ch];
		if (!st) {
			const authorId = m.author?.id;
			st =
				m.guild_id || !isSnowflake(authorId)
					? { kind: "guild", resumeAt: { kind: "unseeded" } }
					: { kind: "dm", dmUserId: authorId, resumeAt: { kind: "unseeded" } };
			this.state.streams[ch] = st;
		}
		if (st.resumeAt.kind === "unseeded") {
			st.resumeAt = { kind: "time", fromMs: ms };
			this.advancing.add(ch);
		}
		if (this.state.recovered.some((r) => r.id === id)) return "dup";
		const prev = this.state.seen[id];
		if (prev && !prev.skip) return "dup";
		if (prev) delete prev.skip;
		else this.state.seen[id] = { ms, ch };
		if (this.advancing.has(ch)) this.raise(ch, ms);
		else {
			const cur = this.sessionMax.get(ch);
			if (!cur || cmpId(id, cur) > 0) this.sessionMax.set(ch, id);
		}
		return "deliver";
	}

	/** 設定から外れたストリームと、その seen・recovered を消す。回収済みの投稿時刻は枠のために残す */
	dropStreams(keep: (ch: Snowflake, s: Stream) => boolean): boolean {
		let changed = false;
		for (const [ch, s] of Object.entries(this.state.streams)) {
			if (keep(ch, s)) continue;
			changed = true;
			delete this.state.streams[ch];
			this.advancing.delete(ch);
			this.sessionMax.delete(ch);
			for (const [id, e] of Object.entries(this.state.seen)) if (e.ch === ch) delete this.state.seen[id];
			const rest: RecoveredEntry[] = [];
			for (const r of this.state.recovered) {
				if (r.ch === ch) this.state.removedRecoveryMs.push(r.ms);
				else rest.push(r);
			}
			this.state.recovered = rest;
		}
		return changed;
	}
}
