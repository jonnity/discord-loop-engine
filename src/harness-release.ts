// harness-release の承認の照合部。bin/harness-release が呼ぶ。
//   node src/harness-release.ts evaluate <issue> <pr> <tag> <A-番号|none>
// 照合の結果を JSON 1 行で出す（{ok:true,…} か {ok:false,reason}）。GitHub や台帳を読めなければ終了 1。
// 承認依頼（gate）に、そのタグを明記した固定行があり、その依頼を人が OK したことを確かめる。
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateAttentionSnapshot } from "./attention-read.ts";
import {
	type CompletedGate,
	evaluateApproval,
	evaluateAttention,
	gh,
	loadPrDiscussion,
	loadRepoLogin,
	readLedger,
	validTime,
} from "./harness-approval.ts";
import { object } from "./notification-receipt.ts";
import { parseReleaseLines, releaseLine } from "./release.ts";

export type ReleaseRefusal =
	| "request-missing"
	| "release-tag-missing"
	| "release-tag-mismatch"
	| "attention-mismatch"
	| "attention-not-approved"
	| "release-tag-not-in-request"
	| "approval-missing"
	| "request-changed";

export type ReleaseEvaluation =
	| { ok: true; head: string; attention: string | null }
	| { ok: false; reason: ReleaseRefusal };

export interface ReleaseEvaluationInput {
	issue: string;
	pr: string;
	tag: string;
	/** --attention の値。gate に A が無い（webhook だけの運用）ときは null */
	attention: string | null;
	head: string;
	login: string;
	owners: string[];
	comments: unknown[];
	reviews: unknown[];
	prUrl: string;
	project?: string;
	snapshot?: unknown;
	sequence?: number;
}

const refuse = (reason: ReleaseRefusal): ReleaseEvaluation => ({ ok: false, reason });

export function evaluateRelease(p: ReleaseEvaluationInput): ReleaseEvaluation {
	// マージ後は awaiting-merge ラベルが外れているので要求しない。labels も使わない（ラベル承認は release の承認に数えない）
	const approval = evaluateApproval({
		issue: p.issue,
		head: p.head,
		login: p.login,
		owners: p.owners,
		comments: p.comments,
		reviews: p.reviews,
		labels: [],
		prUrl: p.prUrl,
		requireAwaitingLabel: false,
	});
	const gate: CompletedGate | undefined = approval.gate;
	if (approval.status !== "ready" || !gate) return refuse("request-missing");
	const request = p.comments.map(object).find((c) => Number(c.id) === gate.commentId);
	const lines = parseReleaseLines(String(request?.body ?? ""));
	if (lines.length === 0) return refuse("release-tag-missing");
	if (lines.length !== 1 || lines[0] !== p.tag) return refuse("release-tag-mismatch");
	let approvedAt: string;
	if (gate.attention) {
		if (p.attention !== gate.attention) return refuse("attention-mismatch");
		const check = evaluateAttention({
			gate,
			project: p.project ?? "",
			issue: p.issue,
			pr: p.pr,
			owners: p.owners,
			snapshot: p.snapshot,
			sequence: p.sequence ?? -1,
		});
		if (check.state !== "approved") return refuse("attention-not-approved");
		// 人が見た Discord の本文（A の summary）にも、同じタグの行があったことを確かめる
		const item = validateAttentionSnapshot(p.snapshot).items.find((i) => i.id === gate.attention);
		if (
			!String(item?.summary ?? "")
				.split(/\r?\n/)
				.includes(releaseLine(p.tag))
		)
			return refuse("release-tag-not-in-request");
		approvedAt = check.resolvedAt;
	} else {
		if (p.attention !== null) return refuse("attention-mismatch");
		if (approval.verdict?.kind !== "merge-ok") return refuse("approval-missing");
		approvedAt = approval.verdict.at;
	}
	// 承認の後に依頼の本文が書き換えられていないこと
	if (!validTime(approvedAt) || Date.parse(gate.completedAt) > Date.parse(approvedAt)) return refuse("request-changed");
	return { ok: true, head: gate.head, attention: gate.attention };
}

async function evaluateFromGithub(issue: string, pr: string, tag: string, attention: string | null) {
	const { repo, login } = await loadRepoLogin();
	const prData = object(JSON.parse(await gh("pr", "view", pr, "--json", "headRefOid,url")));
	if (
		typeof prData.headRefOid !== "string" ||
		!/^[a-f0-9]{40}$/.test(prData.headRefOid) ||
		typeof prData.url !== "string"
	)
		throw Error("PR が不正です");
	const { comments, reviews, owners } = await loadPrDiscussion(repo, pr);
	// 台帳は、gate に A があるときだけ要る。読めなかった場合は、A の照合に進んだときに失敗として扱う
	let ledger: Awaited<ReturnType<typeof readLedger>> | undefined;
	let ledgerError: unknown;
	if (attention !== null) {
		try {
			ledger = await readLedger();
		} catch (error) {
			ledgerError = error;
		}
	}
	const result = evaluateRelease({
		issue,
		pr,
		tag,
		attention,
		head: prData.headRefOid,
		login,
		owners: owners.length ? owners : [repo.split("/")[0] ?? ""],
		comments,
		reviews,
		prUrl: prData.url,
		...(ledger ? { project: ledger.project, snapshot: ledger.snapshot, sequence: ledger.sequence } : {}),
	});
	if (!result.ok && result.reason === "attention-not-approved" && ledgerError) throw ledgerError;
	return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const [command, issue = "", pr = "", tag = "", attention = ""] = process.argv.slice(2);
	if (command !== "evaluate" || !/^[1-9][0-9]*$/.test(issue) || !/^[1-9][0-9]*$/.test(pr) || !tag) {
		console.error("使い方: harness-release.ts evaluate <issue> <pr> <tag> <A-番号|none>");
		process.exitCode = 2;
	} else {
		evaluateFromGithub(issue, pr, tag, attention === "none" ? null : attention)
			.then((r) => console.log(JSON.stringify(r)))
			.catch(() => {
				console.error("承認依頼の読取りに失敗しました");
				process.exitCode = 1;
			});
	}
}
