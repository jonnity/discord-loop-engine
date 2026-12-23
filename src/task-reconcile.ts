// 台帳と GitHub の突き合わせ。GitHub に書かず、毎時のタスク変更は件名と停止解除に限る。
import { type Attention, type Ledger, type NoticeRecord, type Task, validTag } from "./ledger.ts";
import type { Run } from "./projects.ts";
import type { Meta } from "./protocol.ts";
import { checkNextText } from "./refresh.ts";
import { type Facts, facts, readFacts, repoKey, validNumber } from "./task-reconcile-github.ts";

export function scheduleReconcile(run: () => void) {
	run();
	return setInterval(run, 60 * 60_000);
}

export type TaskPatch = Partial<Omit<Task, "id" | "created" | "history">>;
export function followUp(a: Record<string, unknown>, t?: Task) {
	const patch: TaskPatch = {};
	if (a.releaseTag !== undefined) {
		if (typeof a.releaseTag !== "string" || !validTag(a.releaseTag)) throw Error("releaseTag が不正です");
		patch.releaseTag = a.releaseTag;
	}
	if (a.postMerge !== undefined) {
		if (a.postMerge !== "pending" && a.postMerge !== "confirmed")
			throw Error("postMerge は pending または confirmed です");
		patch.postMerge = a.postMerge;
	}
	if (patch.postMerge === "confirmed") {
		if (
			!t ||
			!(t.postMerge === "pending" || (t.postMerge === "confirmed" && t.status === "done")) ||
			a.status !== "done" ||
			typeof a.note !== "string" ||
			!a.note.trim()
		)
			throw Error("公開確認には同じ pending タスク、done、確認根拠の note が必要です");
		if (
			(a.pr !== undefined && a.pr !== t.pr) ||
			(a.issue !== undefined && a.issue !== t.issue) ||
			(patch.releaseTag && patch.releaseTag !== t.releaseTag)
		)
			throw Error("確認対象が異なります");
		patch.next = "";
	} else if (patch.postMerge === "pending" || t?.postMerge === "pending") {
		const next = typeof a.next === "string" ? a.next : t?.next;
		if (!next || !checkNextText(next).ok) throw Error("pending には残作業の next が必要です");
		if ((a.status ?? t?.status) === "done")
			throw Error("公開・反映を確認して postMerge=confirmed と根拠の note を指定してください");
	}
	return patch;
}

export function checkHandoffTo(t: Task, id: string, ledger: Ledger) {
	const seen = new Set([t.id]);
	let current: string | undefined = id;
	do {
		if (!current || seen.has(current)) throw Error("引継ぎ先が空または循環しています");
		seen.add(current);
		const other: Task = ledger.strictTask(current).task;
		if (other.project !== t.project) throw Error("引継ぎ先の project が違います");
		current = other.handoffTo;
	} while (current);
}

export const waitingId = (t: Task) => /^(A-[1-9]\d*)(?=\s|$)/.exec(t.waiting)?.[1];
export const blocked = (t: Task) =>
	t.status !== "done" &&
	(t.status === "blocked" || t.phase === "blocked" || (t.status === "waiting-human" && !!t.blockedBy));
export const matches = (t: Task, a: Attention) =>
	a.project === t.project && a.taskId === t.id && a.issue === t.issue && (!a.pr || a.pr === t.pr);
export function latest(list: Attention[]) {
	return list.reduce<Attention | undefined>(
		(prev, a) => (!prev || BigInt(a.id.slice(2)) > BigInt(prev.id.slice(2)) ? a : prev),
		undefined,
	);
}
const cleared = { blockedAt: undefined, blockedBy: undefined };
export function transition(t: Task, input: TaskPatch, source: "manual" | "phase" | "gate" = "manual") {
	const patch = { ...input };
	const changedPR = patch.pr !== undefined && t.pr !== patch.pr;
	if (patch.status === "done") {
		if (t.postMerge === "pending" && patch.postMerge !== "confirmed") throw Error("公開確認が必要です");
		Object.assign(patch, cleared, { waiting: "", phase: "" });
	} else if (patch.status === "ai-working" || patch.status === "queued" || patch.status === "inbox") {
		Object.assign(patch, cleared);
		if (patch.waiting === undefined) patch.waiting = "";
		if (patch.phase === undefined && ["blocked", "awaiting-merge", "interview"].includes(t.phase)) patch.phase = "";
	} else if (source === "gate") {
		if (!patch.blockedBy) Object.assign(patch, cleared);
	} else if (patch.status === "blocked" || patch.phase === "blocked" || (changedPR && blocked(t))) {
		const continued = source === "phase" && blocked(t) && !changedPR && t.blockedAt;
		if (!continued) {
			const pr = patch.pr ?? t.pr;
			const mergeWait = !!pr && validNumber(pr) && !changedPR && t.phase === "awaiting-merge";
			patch.blockedAt = new Date().toISOString();
			patch.blockedBy = mergeWait ? `pr:${pr}` : undefined;
			if (patch.status === "blocked" && patch.waiting === undefined) patch.waiting = "";
			if (patch.status === "blocked" && patch.phase === undefined) patch.phase = "blocked";
		}
	}
	return patch;
}

function eligibleAnswer(t: Task, a: Attention, list: Attention[]) {
	if (
		!matches(t, a) ||
		a.status !== "resolved" ||
		!a.handedAt ||
		!a.resolvedAt ||
		!a.answer?.trim() ||
		t.status === "done"
	)
		return false;
	if ((t.waiting && waitingId(t) !== a.id) || (t.blockedBy && t.blockedBy !== a.id)) return false;
	if (Date.parse(a.handedAt) < Date.parse(a.resolvedAt) || Date.parse(a.resolvedAt) < Date.parse(a.createdAt))
		return false;
	if (t.blockedAt && Date.parse(t.blockedAt) > Date.parse(a.createdAt)) return false;
	if (latest(list.filter((x) => x.taskId === t.id && x.project === t.project))?.id !== a.id) return false;
	if ((t.status === "blocked" || t.phase === "blocked") && a.kind !== "blocked") return false;
	if (t.phase === "interview" && a.kind !== "interview") return false;
	if (t.phase === "awaiting-merge" && a.kind !== "merge") return false;
	return t.blockedBy === a.id || waitingId(t) === a.id;
}
export function resumePatch(t: Task): TaskPatch {
	const patch: TaskPatch = { status: "ai-working", waiting: "", ...cleared };
	if (["blocked", "awaiting-merge", "interview"].includes(t.phase)) patch.phase = "";
	return patch;
}
export function answered(t: Task, a: Attention, list: Attention[]) {
	return eligibleAnswer(t, a, list) ? resumePatch(t) : undefined;
}

function unblock(t: Task, list: Attention[], remote: Facts) {
	if (!blocked(t) || ["interview", "awaiting-merge"].includes(t.phase)) return;
	const own = list.filter((a) => a.project === t.project && a.taskId === t.id);
	if (own.some((a) => a.status === "open")) return;
	const answer = latest(own);
	if (answer?.kind === "blocked" && eligibleAnswer(t, answer, own)) return answer.id;
	const mergedAt = remote.pr.get(t.pr)?.mergedAt;
	if (!t.blockedAt || !mergedAt || t.waiting || t.blockedBy !== `pr:${t.pr}`) return;
	if (Math.floor(Date.parse(mergedAt) / 1000) > Math.floor(Date.parse(t.blockedAt) / 1000)) return t.blockedBy;
}

// 合致する承認待ちだけを消す。別の停止は、たとえ同じ PR でも独立に判定する。
export function afterMerge(t: Task, a: Attention | undefined, open: Attention[], remote: Facts): TaskPatch {
	if (blocked(t)) return unblock(t, open, remote) ? resumePatch(t) : {};
	if (t.waiting && (!a || waitingId(t) !== a.id)) return {};
	if (t.phase && t.phase !== "awaiting-merge") return {};
	if (open.some((x) => x.status === "open" && x.taskId === t.id) && !t.waiting && t.phase !== "awaiting-merge")
		return {};
	if (t.status === "ai-working" && !t.phase && !t.waiting) return {};
	return resumePatch(t);
}

const missingTitle = (s: string) => !s.trim() || s.trim() === "（件名は未取得）";
function useful(value?: string) {
	return value && !missingTitle(value) && !/[\p{Cc}\p{Surrogate}\u2028\u2029]/u.test(value) ? value.trim() : undefined;
}
type Finding = { reason: string; ids: string[]; scope: string; detail: string; repaired?: boolean };
type Check = (reason: string, scope: string, present: boolean | undefined, detail: string, repaired?: boolean) => void;

function inspect(
	t: Task,
	remote: Facts,
	attention: Attention[] | undefined,
	listed: Set<string> | undefined,
	check: Check,
) {
	const issue = remote.issue.get(t.issue),
		pr = remote.pr.get(t.pr);
	const done = t.status === "done",
		pending = t.postMerge === "pending";
	const patch: TaskPatch = {},
		notes: string[] = [];
	if (missingTitle(t.title)) {
		let title = useful(issue?.title);
		if (!title && (issue || !validNumber(t.issue))) title = useful(pr?.title);
		if (title) {
			patch.title = title;
			notes.push(`件名補完 ${useful(issue?.title) ? `Issue #${t.issue}` : `PR #${t.pr}`}`);
			check("title", `${t.issue}/${t.pr}`, true, "件名を補完しました", true);
		} else if ((!validNumber(t.issue) || issue) && (!validNumber(t.pr) || pr)) {
			check("missing-title", `${t.issue}/${t.pr}`, true, "有効な件名がありません。Issue / PR の対応を確認してください");
		}
	} else {
		check("title", `${t.issue}/${t.pr}`, false, "");
		check("missing-title", `${t.issue}/${t.pr}`, false, "");
	}
	const cause = attention && unblock(t, attention, remote);
	const generation = [t.blockedAt, t.blockedBy].join("/");
	if (cause) {
		Object.assign(patch, resumePatch(t));
		notes.push(`停止解除 ${cause}`);
		check("unblocked", generation, true, `${cause} により停止を解除しました`, true);
	} else if (attention && blocked(t)) {
		const a = attention.find((x) => x.id === (t.blockedBy ?? waitingId(t)) && matches(t, x));
		const unclear =
			a?.status === "resolved" ||
			(pr?.state === "MERGED" && (!t.blockedAt || !!t.waiting)) ||
			(!t.blockedBy && !t.blockedAt);
		if (unclear) check("blocked", generation, true, "停止理由と回答の配送・マージ時刻を確認してください");
	}
	if (issue && !cause) {
		check(
			"issue-open",
			t.issue,
			done && issue.state === "OPEN",
			"台帳は完了、Issue は Open。閉じ忘れか確認してください",
		);
		check(
			"issue-closed",
			t.issue,
			!done && !pending && issue.state === "CLOSED",
			"未完了ですが Issue は Closed。残作業を確認してください",
		);
	}
	check("pending", "", done && pending, "後工程の確認前に完了しています");
	if (pr) {
		check("unmerged", t.pr, done && pr.state !== "MERGED", "台帳は完了、PR は未マージです");
		check("closed-pr", t.pr, !done && pr.state === "CLOSED", "PR は未マージで Closed です");
		if (!cause)
			check("merged", t.pr, !done && !pending && pr.state === "MERGED", "PR マージ後の残作業を確認してください");
		if (attention && listed && pr.state === "MERGED") {
			const gates = attention.filter((x) => matches(t, x) && x.pr === t.pr && x.kind === "merge");
			const last = latest(gates);
			for (const gate of gates) {
				const stale =
					gate.status === "open" ||
					listed.has(gate.id) ||
					waitingId(t) === gate.id ||
					(gate === last && t.phase === "awaiting-merge" && !t.waiting);
				check(
					"merge-wait",
					`${t.pr}/${gate.id}`,
					stale,
					`マージ済みの ${gate.id} が残っています。依頼と phase done の報告を確認してください`,
				);
			}
		}
	}
	if (t.releaseTag) {
		const tag = remote.release.get(t.releaseTag);
		if (tag !== undefined) {
			const published = !!tag && !tag.isDraft && !tag.isPrerelease && !!tag.publishedAt;
			check(
				"release-missing",
				t.releaseTag,
				done && !published,
				"完了ですが指定の正式 Release が見えません。公開先と権限を確認してください",
			);
			check(
				"release-found",
				t.releaseTag,
				!done && pending && published,
				"指定の正式 Release を確認。配布・反映を確認してください",
			);
		}
	}
	return { patch, notes };
}

function duplicates(tasks: Task[]): Finding[] {
	const groups = new Map<string, Task[]>();
	const result: Finding[] = [];
	for (const t of tasks) {
		if (!validNumber(t.issue)) continue;
		const group = groups.get(t.issue) ?? [];
		group.push(t);
		groups.set(t.issue, group);
	}
	for (const [issue, group] of groups) {
		if (group.length > 1 && group.some((t) => t.status !== "done"))
			result.push({
				reason: "duplicate",
				scope: issue,
				ids: group.map((t) => t.id),
				detail: `Issue #${issue} に複数のタスク。重複の疑いがあります`,
			});
	}
	const subjects = new Map<string, Task[]>();
	const reverse = new Map<string, Task[]>();
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const history = (t: Task) => [t.next, ...t.history].join("\n");
	const subject = (t: Task) => useful(t.title)?.replace(/\s+/g, " ");
	for (const task of tasks) {
		const title = subject(task);
		if (title) {
			const list = subjects.get(title) ?? [];
			list.push(task);
			subjects.set(title, list);
		}
		for (const [, id] of history(task).matchAll(/\b(T-\d+)\s*から引継ぎ/g)) {
			if (!id) continue;
			const list = reverse.get(id) ?? [];
			list.push(task);
			reverse.set(id, list);
		}
	}
	for (const t of tasks) {
		if (t.status === "done") continue;
		const text = history(t);
		const newer = (n: Task) =>
			BigInt(n.id.slice(2)) > BigInt(t.id.slice(2)) && Date.parse(n.created) >= Date.parse(t.created);
		const links = new Set<Task>();
		function link(n: Task | undefined) {
			if (n && newer(n)) links.add(n);
		}
		if (t.handoffTo) link(byId.get(t.handoffTo));
		else {
			for (const n of reverse.get(t.id) ?? []) link(n);
			for (const [, id] of text.matchAll(/引継ぎ先\s*(T-\d+)(?!\d)/g)) link(byId.get(id ?? ""));
			for (const [, id] of text.matchAll(/\b(T-\d+)\s*に引継ぎ/g)) link(byId.get(id ?? ""));
			for (const [, issue] of text.matchAll(/#([1-9]\d*)\s*に引継ぎ/g)) {
				const group = groups.get(issue ?? "");
				if (group?.length === 1) link(group[0]);
			}
		}
		if (!links.size && !t.handoffTo) {
			for (const n of subjects.get(subject(t) ?? "") ?? []) {
				if (!validNumber(t.issue) || !validNumber(n.issue)) link(n);
			}
		}
		const [target] = links;
		if (links.size === 1 && target && !(validNumber(t.issue) && t.issue === target.issue)) {
			result.push({
				reason: "handoff",
				scope: "",
				ids: [t.id, target.id],
				detail: "引継ぎ元が未完了です。重複の疑いがあるため後継を確認してください",
			});
		}
	}
	return result;
}

export interface Effects {
	ledger: Ledger;
	exec: Run;
	log: (message: string) => void;
	signal: AbortSignal;
	changed: (project: string) => void;
	deliver: (content: string, meta: Meta) => void;
}
function dependency<T>(read: () => T, log: Effects["log"]): T | undefined {
	try {
		return read();
	} catch {
		log("engine: task-reconcile 台帳の読取に失敗しました");
		return undefined;
	}
}

function publish(
	e: Effects,
	project: string,
	repo: string,
	tasks: Task[],
	found: Map<string, Finding>,
	clear: Set<string>,
	complete: boolean,
) {
	const { ledger, signal } = e;
	let records = ledger.readNotices();
	if (signal.aborted) return;
	const ids = new Map(tasks.map((t) => [t.id, t]));
	const active = records.filter((row) => {
		if (row.stage === "claimed") {
			e.log("engine: task-reconcile 配送結果不明。窓口の履歴を確認してください");
			return true;
		}
		if (clear.has(row.key)) return false;
		const [p, r, reason, group, scope] = JSON.parse(row.key) as [string, string, string, string[], string];
		if (p !== project || r !== repo || found.has(row.key) || !group.every((id) => ids.has(id))) return true;
		if (reason === "duplicate" || reason === "handoff") return !complete;
		const t = ids.get(group[0] ?? "");
		if (t && ["unblocked", "blocked"].includes(reason))
			return blocked(t) && scope === [t.blockedAt, t.blockedBy].join("/");
		return true;
	});
	if (active.length !== records.length) ledger.saveNotices(active);
	records = active;
	const known = new Set(active.map((x) => x.key));
	for (const [key, f] of found) {
		if (signal.aborted || known.has(key)) continue;
		const row: NoticeRecord = { key, stage: "claimed", at: new Date().toISOString() };
		records.push(row);
		ledger.saveNotices(records);
		const targets = f.ids.map((id) => {
			const t = ids.get(id);
			return [
				id,
				t?.status,
				t && validNumber(t.issue) ? `Issue #${t.issue}` : "",
				t && validNumber(t.pr) ? `PR #${t.pr}` : "",
			]
				.filter(Boolean)
				.join(" ");
		});
		if (signal.aborted) return;
		e.deliver(`[${project}] ${targets.join(" / ")}　${f.detail}`, {
			kind: "task-reconcile",
			project,
			reason: f.reason,
			task_ids: f.ids.join(","),
			disposition: f.repaired ? "repaired" : "review",
		});
		row.stage = "accepted";
		ledger.saveNotices(records);
	}
}

export async function reconcile(e: Effects, offset: number) {
	const { ledger: l, signal, log } = e;
	const before = l.taskSnapshot();
	const projects = dependency(() => l.wakeProjects(), log);
	const attention = dependency(() => l.strictAttention(), log);
	const listed = dependency(() => l.listedAttention(), log);
	const groups = new Map<string, Task[]>();
	const queries = new Map<string, Task[]>();
	for (const { task: t } of before.rows.values()) {
		const group = groups.get(t.project) ?? [];
		group.push(t);
		groups.set(t.project, group);
		const p = projects?.find((x) => x.name === t.project);
		const repo = p && p.name !== "-" && repoKey(p.repo);
		if (!repo || !p?.active) continue;
		const tasks = queries.get(repo) ?? [];
		tasks.push(t);
		queries.set(repo, tasks);
	}
	if (before.incomplete) log("engine: task-reconcile 読めないタスクを除外しました");
	const result = await readFacts(queries, e.exec, signal, log, offset);
	if (signal.aborted) return offset;
	const after = l.taskSnapshot();
	const current = dependency(() => l.wakeProjects(), log);
	const latestList = dependency(() => l.strictAttention(), log);
	const currentIds = dependency(() => l.listedAttention(), log);
	for (const [project, tasks] of groups) {
		if (signal.aborted) break;
		const p = projects?.find((x) => x.name === project);
		if (p && !p.active) continue;
		if (!projects || !current || JSON.stringify(p) !== JSON.stringify(current.find((x) => x.name === project)))
			continue;
		const repo = project === "-" ? "" : repoKey(p?.repo ?? "");
		const remote = result.data.get(repo) ?? facts();
		const local = attention?.filter((a) => a.project === project);
		if (JSON.stringify(local) !== JSON.stringify(latestList?.filter((a) => a.project === project))) continue;
		if (local?.some((a) => listed?.has(a.id) !== currentIds?.has(a.id))) continue;
		if (
			tasks.some((t) => before.rows.get(t.id)?.text !== after.rows.get(t.id)?.text) ||
			[...after.rows.values()].filter((x) => x.task.project === project).length !== tasks.length
		)
			continue;
		const found = new Map<string, Finding>(),
			clear = new Set<string>();
		function observe(f: Finding, present = true) {
			const ids = f.ids.sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
			const key = JSON.stringify([project, repo, f.reason, ids, f.scope]);
			if (present) found.set(key, f);
			else clear.add(key);
		}
		let complete = !before.incomplete && !after.incomplete;
		for (const [i, t] of tasks.entries()) {
			const checks: [Finding, boolean][] = [];
			const { patch, notes } = inspect(t, remote, local, listed, (reason, scope, present, detail, repaired) => {
				if (present !== undefined) checks.push([{ reason, ids: [t.id], scope, detail, repaired }, present]);
			});
			if (signal.aborted) return offset;
			if (notes.length) {
				try {
					tasks[i] = l.updateTask(t.id, patch, notes.join("、"));
					e.changed(project);
				} catch {
					log(`engine: task-reconcile ${t.id} の保存に失敗しました`);
					complete = false;
					continue;
				}
			}
			for (const [finding, present] of checks) observe(finding, present);
		}
		if (complete) for (const f of duplicates(tasks)) observe(f);
		try {
			publish(e, project, repo, tasks, found, clear, complete);
		} catch {
			log("engine: task-reconcile 通知履歴または配送を確認してください");
		}
	}
	return result.offset;
}
