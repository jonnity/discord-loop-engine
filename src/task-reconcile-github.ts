// 取得不能は Map の欠測。エラーなしで明示的に null が返った Release と区別する。
import { isObject, parseStrictJson } from "./harness-json.ts";
import { type Task, validTag, validTimestamp } from "./ledger.ts";
import type { Run } from "./projects.ts";

type Issue = { title: string; state: "OPEN" | "CLOSED" };
export type PullRequest = { title: string; state: "OPEN" | "CLOSED" | "MERGED"; mergedAt: string | null };
type Release = { isDraft: boolean; isPrerelease: boolean; publishedAt: string | null };
export function facts() {
	return {
		issue: new Map<string, Issue>(),
		pr: new Map<string, PullRequest>(),
		release: new Map<string, Release | null>(),
	};
}
export type Facts = ReturnType<typeof facts>;
type Ref = { kind: keyof Facts; key: string };
export function validNumber(n: string) {
	return /^[1-9]\d*$/.test(n) && Number(n) <= 2147483647;
}
export function repoKey(repo: string) {
	return /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split("/").some((p) => p === "." || p === "..")
		? repo.toLowerCase()
		: "";
}

function query(repo: string, refs: Ref[]) {
	const [owner, name] = repo.split("/");
	const vars = ["$owner:String!", "$name:String!"];
	const args = ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`];
	const fields = refs.map(({ kind, key }, i) => {
		switch (kind) {
			case "issue":
				return `i${i}:issue(number:${key}){number state title}`;
			case "pr":
				return `p${i}:pullRequest(number:${key}){number state title merged mergedAt}`;
			default:
				vars.push(`$tag${i}:String!`);
				args.push("-f", `tag${i}=${key}`);
				return `r${i}:release(tagName:$tag${i}){tagName isDraft isPrerelease publishedAt}`;
		}
	});
	args.push(
		"-f",
		`query=query TaskReconcile(${vars.join(",")}){repository(owner:$owner,name:$name){nameWithOwner ${fields.join(" ")}}}`,
	);
	return args;
}

function record(out: Facts, { kind, key }: Ref, value: unknown) {
	if (kind === "release" && value === null) {
		out.release.set(key, null);
		return;
	}
	if (!isObject(value)) return;
	if (kind === "release") {
		const { tagName, isDraft, isPrerelease, publishedAt } = value;
		if (
			tagName === key &&
			typeof isDraft === "boolean" &&
			typeof isPrerelease === "boolean" &&
			(publishedAt === null || (validTimestamp(publishedAt) && Date.parse(publishedAt) <= Date.now()))
		)
			out.release.set(key, { isDraft, isPrerelease, publishedAt });
		return;
	}
	const { number, state, title, merged, mergedAt } = value;
	if (number !== Number(key) || typeof title !== "string") return;
	if (kind === "issue") {
		if (state === "OPEN" || state === "CLOSED") out.issue.set(key, { title, state });
	} else if (state === "MERGED" && merged === true && validTimestamp(mergedAt) && Date.parse(mergedAt) <= Date.now()) {
		out.pr.set(key, { title, state, mergedAt });
	} else if ((state === "OPEN" || state === "CLOSED") && merged === false && mergedAt === null) {
		out.pr.set(key, { title, state, mergedAt });
	}
}

type Batch = { repo: string; refs: Ref[] };
function batches(input: Map<string, Pick<Task, "issue" | "pr" | "releaseTag">[]>) {
	const result: Batch[] = [];
	for (const [repo, tasks] of input) {
		if (!repoKey(repo)) continue;
		const refs = new Map<string, Ref>();
		for (const t of tasks) {
			if (validNumber(t.issue)) refs.set(`i${t.issue}`, { kind: "issue", key: t.issue });
			if (validNumber(t.pr)) refs.set(`p${t.pr}`, { kind: "pr", key: t.pr });
			if (t.releaseTag && validTag(t.releaseTag)) refs.set(`r${t.releaseTag}`, { kind: "release", key: t.releaseTag });
		}
		const all = [...refs.values()];
		for (let i = 0; i < all.length; i += 20) result.push({ repo, refs: all.slice(i, i + 20) });
	}
	return result;
}

export async function readFacts(
	input: Parameters<typeof batches>[0],
	exec: Run,
	signal: AbortSignal,
	log: (m: string) => void,
	offset = 0,
) {
	const data = new Map<string, Facts>();
	const queue = batches(input);
	const deadline = performance.now() + 600_000;
	let failures = 0;
	let missing = 0;
	async function fetchBatch(repo: string, refs: Ref[], out: Facts): Promise<void> {
		const remaining = Math.floor(deadline - performance.now());
		if (remaining <= 0 || signal.aborted || failures >= 5) return;
		let split = false;
		try {
			const result = await exec("gh", query(repo, refs), {
				timeoutMs: Math.min(remaining, 10_000),
				maxBuffer: 2097152,
				waitForClose: true,
				signal,
			});
			if (signal.aborted) return;
			if (
				!result.ok &&
				/forbidden|unauthorized|rate.?limit|bad credentials|permission|authentication|HTTP 40[13]/i.test(
					`${result.stderr} ${result.stdout}`,
				)
			) {
				failures = 5;
				return;
			}
			if (result.failure === "timeout") {
				failures++;
				return;
			}
			const response = result.stdout ? parseStrictJson(result.stdout) : null;
			if (!isObject(response) || response.errors != null || !result.ok) {
				failures++;
				split = true;
				if (isObject(response) && /FORBIDDEN|RATE_LIMITED|UNAUTHORIZED/i.test(JSON.stringify(response.errors)))
					failures = 5;
			} else if (isObject(response.data) && isObject(response.data.repository)) {
				const r = response.data.repository;
				if (typeof r.nameWithOwner !== "string" || repoKey(r.nameWithOwner) !== repo) return;
				failures = 0;
				for (const [i, ref] of refs.entries()) record(out, ref, r[ref.kind.charAt(0) + i]);
			}
		} catch {
			failures++;
			split = true;
		}
		if (split && refs.length > 1 && failures < 5) {
			const mid = Math.ceil(refs.length / 2);
			await fetchBatch(repo, refs.slice(0, mid), out);
			await fetchBatch(repo, refs.slice(mid), out);
		}
	}
	let index = 0;
	for (; index < queue.length; index++) {
		if (signal.aborted || performance.now() >= deadline || failures >= 5) break;
		const batch = queue[(offset + index) % queue.length];
		if (!batch) continue;
		const { repo, refs } = batch;
		const out = data.get(repo) ?? facts();
		data.set(repo, out);
		await fetchBatch(repo, refs, out);
		missing += refs.filter((r) => !out[r.kind].has(r.key)).length;
	}
	if (!signal.aborted && (missing || index < queue.length))
		log(`engine: task-reconcile 取得不能 ${missing} 件、未処理 ${queue.length - index} 組`);
	return { data, offset: index === queue.length ? 0 : offset + index };
}
