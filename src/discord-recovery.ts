// 停止中・断絶中の Discord 投稿を、Gateway が新しいセッションを張るたび（READY）に REST の履歴から回収する。
// 範囲は常に「保存した位置」と「Discord の時刻で直近24時間」の新しい方で上から押さえ、回収で配送する件数は
// 直近24時間で合計 MAX_RECOVERED 件まで。ホストの時計は使わず、HTTP Date と Snowflake だけで時刻を決める。
// REST は通常受信・engine の起動を待たせない（期限・abort つきの別経路で、世代は常に1本）。

import {
	cmpId,
	type DiscordInboxV1,
	type InboxStore,
	isSnowflake,
	maxIdAtMs,
	minId,
	type Snowflake,
	snowMs,
} from "./discord-inbox.ts";
import type { Meta } from "./protocol.ts";
import type { RecoveryApi, RecoveryResponse } from "./rest.ts";
import { type DiscordMessage, isOkEmoji, type RouteResult, sanitizeUser } from "./route.ts";

export const DAY_MS = 86_400_000;
export const MAX_RECOVERED = 50;
/** Date は秒の先頭に丸められるので、その秒の終わりと Discord 内の時計差の余裕までを境界に含める */
export const CUT_MARGIN_MS = 2000;
export const LIMITS = {
	attemptMs: 3000,
	historyMs: 20_000,
	totalMs: 30_000,
	pagesPerChannel: 20,
	pagesPerGeneration: 100,
	genGapMs: 10_000,
	retryMs: [60_000, 300_000, 900_000],
	retryRepeatMs: 3_600_000,
	reactionPages: 10,
} as const;

type Delivered = Extract<RouteResult, { action: "deliver" }>;

export interface ReactionHooks {
	/** 回答待ちの merge 依頼と、その通知メッセージ（分割分を含む）。既定チャンネルのものだけ */
	targets(): { attention: string; channelId: string; messageIds: string[] }[];
	/** 設定の絵文字。無効なら null */
	emoji(): string | null;
	/** 許可ユーザーの押下を、ライブと同じ照合を通して承認に使う。適用したら true */
	apply(attention: string, userId: string, userName: string, messageId: string): Promise<boolean>;
}

export interface RecoveryHooks {
	channelIds(): string[];
	allowedUserIds(): string[];
	/** 通常受信と同じ route。許可・帰属・本人確認を共有する（権限中継は消費しない） */
	classify(msg: DiscordMessage): RouteResult;
	deliver(msg: DiscordMessage, r: Delivered, postedMs: number): void;
	notice(kind: "skipped" | "unverified", text: string, meta: Meta): void;
	reactions?: ReactionHooks;
}

export interface RecoveryDeps {
	api: RecoveryApi;
	store: InboxStore;
	hooks: RecoveryHooks;
	log?: (m: string) => void;
	mono?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
}

type Cls = "auth" | "determ" | "transient";
type Got =
	| { ok: true; res: RecoveryResponse }
	| { ok: false; cls: Cls; reason: string; global?: boolean; retryMs?: number };

type End = "reached" | "budget" | "empty" | "determ" | "transient" | "untouched";
interface ChanResult {
	ch: Snowflake;
	end: End;
	reason: string;
	pages: DiscordMessage[][];
	guildId?: string;
	floorReached: boolean;
	retryMs?: number;
	global?: boolean;
}

const IMF = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function parseHttpDate(v: string | null): number | null {
	if (v === null || !IMF.test(v)) return null;
	const t = Date.parse(v);
	return Number.isFinite(t) ? t : null;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const t = setTimeout(done, ms);
		function done() {
			clearTimeout(t);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

export class Recovery {
	private d: RecoveryDeps;
	private gen = 0;
	private ctrl: AbortController | null = null;
	private retryTimer: unknown = null;
	private retryIdx = 0;
	private lastStart: number | null = null;
	private firstBot: string | null = null;
	private told = new Set<string>();
	private reactionPending = false;
	private stopped = false;
	private warnedUnreadable = false;
	/** 試験が世代の完了を待つための印 */
	idle: Promise<void> = Promise.resolve();

	constructor(deps: RecoveryDeps) {
		this.d = deps;
	}

	private log(m: string) {
		this.d.log?.(m);
	}
	private mono() {
		return this.d.mono ? this.d.mono() : performance.now();
	}
	private sleep(ms: number, signal: AbortSignal) {
		return (this.d.sleep ?? defaultSleep)(ms, signal);
	}

	stop() {
		this.stopped = true;
		this.cancel();
	}

	private cancel() {
		this.ctrl?.abort();
		this.ctrl = null;
		if (this.retryTimer !== null) (this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.retryTimer);
		this.retryTimer = null;
	}

	/** READY を受けるたび（起動時の最初も、再 Identify も同じ処理）。同期で状態を戻してから走査を開く */
	onReady(botId: string | null) {
		const { store } = this.d;
		store.advancing.clear();
		store.sessionMax.clear();
		this.cancel();
		const g = ++this.gen;
		if (this.stopped || !botId) return;
		if (!store.persistent) {
			if (!this.warnedUnreadable) {
				this.warnedUnreadable = true;
				this.d.hooks.notice(
					"unverified",
					`【回収範囲を確認できなかった】受信記録（discord-inbox.json）を読めないため、停止中の投稿の回収を行いません（${store.loadError ?? "不明"}）。通常の受信は続けています。`,
					{ kind: "discord-recovery-notice", notice_type: "unverified" },
				);
			}
			return;
		}
		this.firstBot ??= botId;
		if (botId !== this.firstBot) {
			this.d.hooks.notice(
				"unverified",
				"【回収範囲を確認できなかった】接続した Bot が起動時と違うため、停止中の投稿の回収を行いませんでした（原因: Bot ID）。",
				{ kind: "discord-recovery-notice", notice_type: "unverified" },
			);
			return;
		}
		this.retryIdx = 0;
		this.reactionPending = this.d.hooks.reactions !== undefined;
		this.launch(g, null);
	}

	private launch(g: number, only: Snowflake[] | null) {
		this.idle = this.run(g, only).catch((e: Error) => this.log(`engine: 回収の失敗 ${e.message}`));
	}

	private targets(): Snowflake[] {
		const { store, hooks } = this.d;
		const out = new Set(hooks.channelIds().filter(isSnowflake));
		for (const [ch, s] of Object.entries(store.state.streams))
			if (s.kind === "dm" && s.dmUserId && hooks.allowedUserIds().includes(s.dmUserId)) out.add(ch);
		return [...out];
	}

	private async get(route: string, signal: AbortSignal, t0: number): Promise<Got> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const remaining = LIMITS.totalMs - (this.mono() - t0);
			if (remaining <= 0) return { ok: false, cls: "transient", reason: "期限" };
			let res: RecoveryResponse;
			try {
				res = await this.d.api.recoveryGet(route, { signal, timeoutMs: Math.min(LIMITS.attemptMs, remaining) });
			} catch {
				return { ok: false, cls: "transient", reason: signal.aborted ? "中断" : "接続" };
			}
			if (signal.aborted) return { ok: false, cls: "transient", reason: "中断" };
			if (res.status === 429) {
				const ra = res.retryAfter;
				const valid = ra !== null && Number.isFinite(ra) && ra >= 0;
				if (res.global)
					return { ok: false, cls: "transient", reason: "429", global: true, ...(valid ? { retryMs: ra * 1000 } : {}) };
				if (attempt === 0 && valid && ra * 1000 <= LIMITS.totalMs - (this.mono() - t0)) {
					await this.sleep(ra * 1000, signal);
					continue;
				}
				return { ok: false, cls: "transient", reason: "429" };
			}
			if (res.status === 401) return { ok: false, cls: "auth", reason: "認証" };
			if (res.status === 403 || res.status === 404) return { ok: false, cls: "determ", reason: "権限" };
			if (res.status >= 500) return { ok: false, cls: "transient", reason: `HTTP ${res.status}` };
			if (res.status < 200 || res.status >= 300) return { ok: false, cls: "determ", reason: `HTTP ${res.status}` };
			if (res.bodyError) return { ok: false, cls: "determ", reason: "応答不正" };
			return { ok: true, res };
		}
		return { ok: false, cls: "transient", reason: "429" };
	}

	private async run(g: number, only: Snowflake[] | null) {
		const { store, hooks } = this.d;
		const ctrl = new AbortController();
		this.ctrl = ctrl;
		const signal = ctrl.signal;
		const cur = () => this.gen === g && !signal.aborted && !this.stopped;

		// 世代の間隔: 直前の世代の開始から最短10秒
		if (this.lastStart !== null) {
			const wait = this.lastStart + LIMITS.genGapMs - this.mono();
			if (wait > 0) await this.sleep(wait, signal);
			if (!cur()) return;
		}
		const t0 = this.mono();
		this.lastStart = t0;

		// 設定から外れたストリームを、履歴走査の前に掃除する
		const keepable = new Set(this.targets());
		if (store.dropStreams((ch) => keepable.has(ch))) await store.persist();
		if (!cur()) return;
		const channels = only ?? [...keepable];

		const me = await this.get("/users/@me", signal, t0);
		if (!cur()) return;
		const stopGen = async (reason: string, retry: boolean) => {
			this.emitUnverified([], reason, true);
			if (retry) this.scheduleRetry(g, channels, 0);
		};
		if (!me.ok) {
			if (me.cls === "auth") return stopGen("認証", false);
			if (me.cls === "determ") return this.dateViolation(g, channels);
			this.emitTransient(channels, "失敗");
			this.scheduleRetry(g, channels, me.retryMs ?? 0);
			return;
		}
		const user = me.res.body as { id?: unknown } | null;
		const dateMs = parseHttpDate(me.res.date);
		const prev = store.state.lastDiscordDateMs;
		if (
			dateMs === null ||
			user?.id !== this.firstBot ||
			(me.res.age !== null && me.res.age !== "0") ||
			(prev !== null && dateMs < prev)
		)
			return this.dateViolation(g, channels);
		store.state.lastDiscordDateMs = dateMs;

		const edge = dateMs - DAY_MS;
		const cut = maxIdAtMs(dateMs + 999 + CUT_MARGIN_MS);
		const secStart = Math.floor(dateMs / 1000) * 1000;

		// 導入初回・新しく監視に加わったチャンネルは、履歴を読まずに位置だけ置く
		const scan: Snowflake[] = [];
		let seeded = false;
		for (const ch of channels) {
			const s = store.state.streams[ch];
			if (!s || s.resumeAt.kind === "unseeded") {
				store.state.streams[ch] = {
					...(s ?? { kind: "guild" as const }),
					resumeAt: { kind: "time", fromMs: secStart },
				};
				store.advancing.add(ch);
				seeded = true;
			} else scan.push(ch);
		}
		if (seeded) await store.persist();
		if (!cur()) return;

		const results: ChanResult[] = [];
		let pagesTotal = 0;
		let stopAll: { global: true } | null = null;
		for (const ch of scan) {
			if (!cur()) return;
			const elapsed = this.mono() - t0;
			if (stopAll) {
				results.push(this.blank(ch, "transient", "失敗"));
				continue;
			}
			if (pagesTotal >= LIMITS.pagesPerGeneration || elapsed >= LIMITS.historyMs) {
				results.push(this.blank(ch, "untouched", ""));
				continue;
			}
			const r = await this.scanChannel(ch, { signal, t0, edge, cut, pagesTotal });
			if (!cur()) return;
			pagesTotal += r.pages.length;
			if (r.global) stopAll = { global: true };
			if (r.reason === "認証") return stopGen("認証", false);
			results.push(r);
		}
		const chosen = this.commit(results, edge, cut);
		if (!(await store.persist()) && store.persistent) this.log("engine: 回収の確定を保存できませんでした");
		// 配送と通知は確定の保存より後
		for (const m of chosen) {
			const r = hooks.classify(m);
			if (r.action === "deliver") hooks.deliver(m, r, snowMs(m.id));
		}
		this.flush();
		if (!cur()) return;

		if (this.reactionPending && hooks.reactions) {
			const done = await this.checkReactions(signal, cur);
			if (done) this.reactionPending = false;
		}
		const again = results.filter((r) => r.end === "transient" || r.end === "untouched");
		if (again.length > 0 || this.reactionPending)
			this.scheduleRetry(
				g,
				again.map((r) => r.ch),
				Math.max(0, ...again.map((r) => r.retryMs ?? 0)),
			);
	}

	private blank(ch: Snowflake, end: End, reason: string): ChanResult {
		return { ch, end, reason, pages: [], floorReached: false };
	}

	// 通知は世代の確定の後にまとめて出す（保存より先に窓口へ渡さない）
	private outbox: { kind: "skipped" | "unverified"; text: string; meta: Meta }[] = [];
	private flush() {
		const items = this.outbox;
		this.outbox = [];
		for (const n of items) this.d.hooks.notice(n.kind, n.text, n.meta);
	}

	private emitUnverified(rows: { ch: string; reason: string }[], whole: string | null, flushNow: boolean) {
		const lines = rows.map((r) => `- <#${r.ch}>: ${r.reason}`);
		const text = `【回収範囲を確認できなかった】${whole ? `原因: ${whole}。` : ""}停止中の投稿を取りこぼしている可能性があります。必要なら Discord で直接確認してください。${lines.length ? `\n${lines.join("\n")}` : ""}`;
		this.outbox.push({
			kind: "unverified",
			text,
			meta: { kind: "discord-recovery-notice", notice_type: "unverified" },
		});
		if (flushNow) this.flush();
	}

	/** 一時的な失敗の通知は、同じチャンネル・同じ floor についてこのプロセスで1回だけ */
	private emitTransient(chs: Snowflake[], reason: string) {
		const rows = chs
			.filter((ch) => {
				const key = `${ch}:${this.d.store.floorOf(ch)}`;
				if (this.told.has(key)) return false;
				this.told.add(key);
				return true;
			})
			.map((ch) => ({ ch, reason }));
		if (rows.length) this.emitUnverified(rows, null, true);
	}

	private async dateViolation(g: number, channels: Snowflake[]) {
		const { store } = this.d;
		if (this.gen !== g) return;
		for (const ch of channels) {
			if (!store.state.streams[ch]) store.state.streams[ch] = { kind: "guild", resumeAt: { kind: "unseeded" } };
			store.advancing.add(ch);
		}
		await store.persist();
		this.emitUnverified([], "Discord の時刻（HTTP Date）を検証できません", true);
	}

	private scheduleRetry(g: number, channels: Snowflake[], minMs: number) {
		if (this.gen !== g || this.stopped) return;
		const i = this.retryIdx++;
		const base = i < LIMITS.retryMs.length ? (LIMITS.retryMs[i] as number) : LIMITS.retryRepeatMs;
		const delay = Math.max(base, minMs);
		const set = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.retryTimer = set(() => {
			this.retryTimer = null;
			if (this.gen !== g || this.stopped) return;
			this.launch(g, channels);
		}, delay);
	}

	private stream(ch: Snowflake) {
		return this.d.store.state.streams[ch];
	}

	private async scanChannel(
		ch: Snowflake,
		c: { signal: AbortSignal; t0: number; edge: number; cut: Snowflake; pagesTotal: number },
	): Promise<ChanResult> {
		const { store } = this.d;
		const floor = store.floorOf(ch) ?? 0;
		const lower = Math.max(floor, c.edge);
		const out = this.blank(ch, "reached", "");
		const fail = (g: Extract<Got, { ok: false }>): ChanResult => {
			if (g.cls === "auth") return { ...out, end: "transient", reason: "認証" };
			if (g.cls === "determ") return { ...out, end: "determ", reason: g.reason };
			return {
				...out,
				end: "transient",
				reason: g.reason,
				...(g.global ? { global: true } : {}),
				...(g.retryMs !== undefined ? { retryMs: g.retryMs } : {}),
			};
		};
		const info = await this.get(`/channels/${ch}`, c.signal, c.t0);
		if (!info.ok) return fail(info);
		const ib = info.res.body as { id?: unknown; guild_id?: unknown } | null;
		if (ib?.id !== ch) return { ...out, end: "determ", reason: "応答不正" };
		if (typeof ib.guild_id === "string") out.guildId = ib.guild_id;
		let before: Snowflake | undefined;
		for (let pageNo = 0; ; pageNo++) {
			if (
				pageNo > 0 &&
				(pageNo >= LIMITS.pagesPerChannel ||
					c.pagesTotal + out.pages.length >= LIMITS.pagesPerGeneration ||
					this.mono() - c.t0 >= LIMITS.historyMs)
			)
				return { ...out, end: "budget", reason: "予算切れ" };
			const g = await this.get(
				`/channels/${ch}/messages?limit=100${before ? `&before=${before}` : ""}`,
				c.signal,
				c.t0,
			);
			if (!g.ok) {
				// 決まって起きる失敗は検証済みページがあれば完了、一時的な失敗は候補を捨てて再試行
				const r = fail(g);
				return r.end === "transient" ? { ...r, pages: [] } : r;
			}
			const page = this.validate(g.res.body, ch, out.guildId, before);
			if (!page) return { ...out, end: "determ", reason: "応答不正" };
			if (page.length === 0 && pageNo === 0) return { ...out, end: "empty", reason: "空" };
			out.pages.push(page);
			const reachedLower = page.some((m) => cmpId(m.id, c.cut) <= 0 && snowMs(m.id) < lower);
			if (page.some((m) => snowMs(m.id) < floor)) out.floorReached = true;
			if (page.length < 100) {
				out.floorReached = true;
				return { ...out, end: "reached", reason: "" };
			}
			if (reachedLower) return { ...out, end: "reached", reason: "" };
			before = (page[page.length - 1] as DiscordMessage).id;
		}
	}

	/** 全件を検証してから受理する。降順・チャンネル・author・before より小さいこと */
	private validate(
		body: unknown,
		ch: Snowflake,
		guildId: string | undefined,
		before?: Snowflake,
	): DiscordMessage[] | null {
		if (!Array.isArray(body) || body.length > 100) return null;
		const out: DiscordMessage[] = [];
		let prev: Snowflake | undefined = before;
		for (const raw of body) {
			const m = raw as DiscordMessage | null;
			if (typeof m !== "object" || m === null) return null;
			if (!isSnowflake(m.id) || m.channel_id !== ch) return null;
			if (typeof m.author !== "object" || m.author === null || typeof m.author.id !== "string") return null;
			if (m.content !== undefined && typeof m.content !== "string") return null;
			if (prev !== undefined && cmpId(m.id, prev) >= 0) return null;
			prev = m.id;
			out.push(guildId && !m.guild_id ? { ...m, guild_id: guildId } : m);
		}
		return out;
	}

	private eligible(m: DiscordMessage, ch: Snowflake): boolean {
		const stream = this.stream(ch);
		if (stream?.kind === "dm" && stream.dmUserId && m.author?.id !== stream.dmUserId) return false;
		if ((m.content ?? "").trim() === "") return false;
		return this.d.hooks.classify(m).action === "deliver";
	}

	/** 世代の確定。メモリ上の状態を1回でまとめて更新し、配送する投稿を返す（保存・配送は呼び出し側） */
	private commit(results: ChanResult[], edge: number, cut: Snowflake): DiscordMessage[] {
		const { store } = this.d;
		const st: DiscordInboxV1 = store.state;
		const done = results.filter(
			(r) => r.end === "reached" || r.end === "budget" || r.end === "empty" || r.end === "determ",
		);
		const unverified: { ch: string; reason: string }[] = [];
		const older = new Map<string, number>();

		// 候補（境界 ID 以下・下限以上・未受領）と、24時間より古い区間の未受領
		const cands: { msg: DiscordMessage; ch: Snowflake }[] = [];
		for (const r of done) {
			const floor = store.floorOf(r.ch) ?? 0;
			const lower = Math.max(floor, edge);
			const seen = new Set<string>();
			for (const m of r.pages.flat()) {
				if (cmpId(m.id, cut) > 0 || seen.has(m.id)) continue;
				seen.add(m.id);
				const ms = snowMs(m.id);
				if (ms < floor || store.received(m.id) || !this.eligible(m, r.ch)) continue;
				if (ms >= lower) cands.push({ msg: m, ch: r.ch });
				else older.set(r.ch, (older.get(r.ch) ?? 0) + 1);
			}
			if (r.end === "reached" && floor < edge && !r.floorReached)
				unverified.push({ ch: r.ch, reason: "24時間より前の範囲" });
			if (r.end === "budget") unverified.push({ ch: r.ch, reason: "予算切れ（ページ数・時間の上限）" });
			if (r.end === "empty") unverified.push({ ch: r.ch, reason: "履歴が空（権限不足の可能性）" });
			if (r.end === "determ") unverified.push({ ch: r.ch, reason: r.reason });
		}

		// 50件の枠
		const used =
			st.recovered.filter((x) => x.ms >= edge).length + st.removedRecoveryMs.filter((ms) => ms >= edge).length;
		const budget = Math.max(0, MAX_RECOVERED - used);
		cands.sort((a, b) => cmpId(b.msg.id, a.msg.id));
		const chosen = cands.slice(0, budget).reverse();
		const skipped = cands.slice(budget);
		const skippedBy = new Map<string, number>(older);
		for (const { msg, ch } of chosen) {
			st.recovered.push({ id: msg.id, ms: snowMs(msg.id), ch });
		}
		for (const { msg, ch } of skipped) {
			st.seen[msg.id] = { ms: snowMs(msg.id), ch, skip: true };
			skippedBy.set(ch, (skippedBy.get(ch) ?? 0) + 1);
		}

		// 位置の確定（式A / 式B）
		for (const r of done) {
			const floor = store.floorOf(r.ch) ?? 0;
			let pos = Math.max(floor, edge);
			const first = r.pages[0]?.[0];
			if (first && r.end !== "empty") pos = Math.max(pos, snowMs(minId(first.id, cut)));
			const sm = store.sessionMax.get(r.ch);
			if (sm) pos = Math.max(pos, snowMs(sm));
			store.raise(r.ch, pos);
			store.advancing.add(r.ch);
		}
		st.recovered = st.recovered.filter((x) => x.ms >= edge);
		st.removedRecoveryMs = st.removedRecoveryMs.filter((ms) => ms >= edge);

		// 一時的な失敗の通知は同じ floor で1回だけ
		for (const r of results.filter((x) => x.end === "transient")) {
			const key = `${r.ch}:${store.floorOf(r.ch)}`;
			if (this.told.has(key)) continue;
			this.told.add(key);
			unverified.push({ ch: r.ch, reason: r.reason || "失敗" });
		}
		const total = [...skippedBy.values()].reduce((a, b) => a + b, 0);
		if (total > 0) {
			const lines = [...skippedBy].map(([ch, n]) => `- <#${ch}>: ${n} 件`);
			this.outbox.push({
				kind: "skipped",
				text: `【回収しなかった投稿がある】停止中に届いた許可ユーザーの投稿のうち ${total} 件は、回収の範囲（直近24時間・最大${MAX_RECOVERED}件）を超えたため窓口に渡していません。必要なら Discord で直接確認してください。\n${lines.join("\n")}`,
				meta: { kind: "discord-recovery-notice", notice_type: "skipped" },
			});
		}
		if (unverified.length > 0) this.emitUnverified(unverified, null, false);
		return chosen.map((c) => c.msg);
	}

	/** 未回答の merge 依頼に付いたリアクションを照合する。全部確かめられたら true */
	private async checkReactions(signal: AbortSignal, cur: () => boolean): Promise<boolean> {
		const rh = this.d.hooks.reactions;
		const emoji = rh?.emoji();
		if (!rh || !emoji) return true;
		const t0 = this.mono();
		let ok = true;
		for (const target of rh.targets()) {
			let applied = false;
			for (const mid of target.messageIds) {
				if (!cur() || applied) return false;
				const r = await this.get(`/channels/${target.channelId}/messages/${mid}`, signal, t0);
				if (!r.ok) {
					if (r.cls !== "determ") ok = false;
					if (r.cls === "auth") return false;
					continue;
				}
				const msg = r.res.body as { reactions?: { emoji?: { id: string | null; name: string | null } }[] } | null;
				for (const re of msg?.reactions ?? []) {
					const e = re.emoji;
					if (!e || !isOkEmoji(e, emoji) || e.name === null) continue;
					for (const type of [0, 1]) {
						let after: string | undefined;
						for (let p = 0; p < LIMITS.reactionPages && !applied; p++) {
							const u = await this.get(
								`/channels/${target.channelId}/messages/${mid}/reactions/${encodeURIComponent(e.name)}?limit=100&type=${type}${after ? `&after=${after}` : ""}`,
								signal,
								t0,
							);
							if (!u.ok) {
								if (u.cls !== "determ") ok = false;
								break;
							}
							const users = u.res.body;
							if (!Array.isArray(users)) break;
							for (const x of users as { id?: string; username?: string; global_name?: string; bot?: boolean }[]) {
								if (typeof x?.id !== "string" || x.bot === true || x.id === this.firstBot) continue;
								if (!this.d.hooks.allowedUserIds().includes(x.id)) continue;
								const name = sanitizeUser(x.global_name || x.username || x.id, x.id);
								if (!cur()) return false;
								if (await rh.apply(target.attention, x.id, name, mid)) {
									applied = true;
									break;
								}
							}
							const last = (users as { id?: string }[]).at(-1)?.id;
							if (users.length < 100 || typeof last !== "string") break;
							after = last;
						}
					}
				}
			}
		}
		return ok;
	}
}
