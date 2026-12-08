import { isObject } from "./harness-json.ts";
import { contentOf, issueLoopStart, userText, workOf } from "./idle-usage.ts";
import {
	absolutePath,
	count,
	type Diagnostics,
	type Layout,
	type ProjectMatch,
	string,
	timestamp,
} from "./phase-usage-input.ts";
import { parseUsage, type Usage } from "./usage-summary.ts";

export type Actor = "main" | "subagent" | "unknown";
export type Phase = "design" | "implementation" | "review" | "patrol" | "unknown";
type Origin = "wake" | "scheduled" | "manual" | "unknown";
type ReviewRole = "skeptic" | "verifier" | "unknown";
type ReviewKind = "spec" | "impl";
type Turn = {
	at: number;
	origin: Origin;
	concierge: boolean;
	work: boolean;
	completeAt: number | undefined;
	mixed: boolean;
	damaged: boolean;
};
type Review = { kind: ReviewKind; trials: Map<PendingAgent, ReviewRole> };
type Work = { phase: Exclude<Phase, "patrol" | "unknown">; issue: string; review?: Review; role?: ReviewRole };
type Activity = { work?: Work; tick?: Turn; reason: string; at: number };
type Attribution = { actor: Actor; actorReason: string; actorKey?: string; session?: string };
export type Candidate = {
	at: number;
	id: string;
	model?: string;
	usage: Usage;
	compensated: number;
	identity: Attribution;
	project: ProjectMatch;
	activity: Activity;
};
type PhaseTool = { tag: "transition" | "codex"; issue: string; value: string; expected: string };
type AgentTool = {
	tag: "agent";
	role: ReviewRole;
	reviewJob?: { issue: string; kind: ReviewKind };
	replacement?: boolean;
	delegation?: { phase: "design" | "implementation"; issue: string };
};
type Tool = { id: string } & (PhaseTool | AgentTool);
type Result = { id: string; failed: boolean; phases: Set<string>; codex: Set<string>; agents: Set<string> };
type Common = { at: number; identity: Attribution; cwd?: string };
type Event =
	| { kind: "gap" }
	| (Common & {
			kind: "user";
			boundary: boolean;
			compact: boolean;
			start?: Origin;
			concierge?: Origin;
			results: Result[];
	  })
	| (Common & {
			kind: "assistant";
			usage?: Omit<Candidate, keyof Common | "identity" | "project" | "activity">;
			tools: Tool[];
			work: boolean;
			damaged: boolean;
			complete: boolean;
	  });
export type Log = { layout: Layout; events: Event[]; stable: boolean };
type PendingAgent = { tool: AgentTool; activity: Activity; at: number; project: ProjectMatch; reviewWork?: Work };
type Link = { log: Log; id: string };
export type Evidence = {
	markers: Diagnostics;
	rules: Record<string, { messages: number; characters: number; bytes: number }>;
};

const state = (reason: string): Activity => ({ reason, at: Number.NEGATIVE_INFINITY });
const phaseByTransition = new Map<string, Work["phase"]>([
	["designing", "design"],
	["implementing", "implementation"],
	["spec-review", "review"],
	["impl-review", "review"],
]);
const issueNumber = "[1-9][0-9]*";
const executable = (name: string) =>
	`(?:(?:[A-Za-z0-9_./-]+/)?${name}|"(?:/[A-Za-z0-9_./ -]+/)${name}"|'(?:/[A-Za-z0-9_./ -]+/)${name}')`;
const phaseCommand = new RegExp(`^${executable("harness-phase")}[ \\t]+(${issueNumber})[ \\t]+([a-z-]+)(?=$|[ \\t])`);
const codexCommand = new RegExp(
	`^${executable("harness-codex")}[ \\t]+start[ \\t]+(["']?)(codex-(spec|impl)-(${issueNumber}))\\1[ \\t]+`,
);
const shellWord = String.raw`(?:[A-Za-z0-9_./:=,@%+~-]+|"(?:[^"\\$\x60\r\n])*"|'(?:[^'\r\n])*')`;
const shellArgs = new RegExp(`^(?:[ \\t]+${shellWord})*[ \\t]*(?:\\|\\|[ \\t]+exit[ \\t]+1)?$`);
const codexArgs = new RegExp(`^${shellWord}[ \\t]+${shellWord}[ \\t]*$`);
const successLine = /^harness-phase: #([1-9][0-9]*) → ([a-z-]+)$/;
const codexLine = /^started: (codex-(?:spec|impl)-[1-9][0-9]*) \([@0-9]+\)$/;
const agentLine = /^[ \t]*(?:agentId:\s*|Agent ID:\s*)([0-9a-zA-Z-]+)\b/;
const readOrigin = (row: Record<string, unknown>): Origin => {
	const wake = row.wakeupSource === "dle" || row.wakeupSource === "work-wake" || row.turnOrigin === "wake";
	const scheduled =
		row.turnOrigin === "scheduled" || Boolean(string(row.scheduledTaskId) || string(row.scheduledFireId));
	if (wake && scheduled) return "unknown";
	if (wake) return "wake";
	if (scheduled) return "scheduled";
	return row.turnOrigin === "manual" ? "manual" : "unknown";
};

function actor(row: Record<string, unknown>, layout: Layout, hasParent: boolean): Attribution {
	const session = string(row.sessionId);
	const agent = string(row.agentId);
	const layoutOnly = row.isSidechain === undefined && row.agentId === undefined;
	const unknown = (actorReason: string, actorKey?: string): Attribution => ({
		actor: "unknown",
		actorReason,
		session,
		actorKey,
	});
	if (layout.kind === "unknown") {
		const key =
			row.isSidechain === false && row.agentId === undefined
				? "main"
				: row.isSidechain === true && agent
					? `subagent:${agent}`
					: undefined;
		return unknown("unknown-layout", key);
	}
	if (session !== layout.session) return unknown(session ? "session-layout-mismatch" : "missing-session");
	if (
		layout.kind === "main" &&
		(row.agentId !== undefined || (row.isSidechain !== undefined && row.isSidechain !== false))
	)
		return unknown("actor-conflict");
	if (
		layout.kind === "subagent" &&
		((row.agentId !== undefined && agent !== layout.agent) ||
			(row.isSidechain !== undefined && row.isSidechain !== true))
	)
		return unknown("actor-conflict");
	const actorKey = layout.kind === "main" ? "main" : `subagent:${layout.agent}`;
	if (layout.kind === "subagent" && !hasParent) return unknown("missing-parent", actorKey);
	return { actor: layout.kind, actorReason: layoutOnly ? "layout-only" : "layout-and-fields", session, actorKey };
}

function agentReviewJob(prompt: string): AgentTool["reviewJob"] {
	const headers = [
		...prompt.matchAll(/候補:[ \t]+project=([A-Za-z0-9_.-]+)[ \t]+issue=#([1-9][0-9]*)[ \t]+kind=(spec|impl)\b/g),
	];
	const contracts = new Set(headers.map(([, project, issue, kind]) => `${project}:${issue}:${kind}`));
	const [, project, issue, kind] = headers[0] ?? [];
	if (contracts.size !== 1 || !project || !issue || (kind !== "spec" && kind !== "impl")) return;
	const paths = [...prompt.matchAll(/\/([A-Za-z0-9_.-]+-review-(?:spec|impl)-candidate\.md)\b/g)];
	const files = new Set(paths.map(([, name]) => name));
	if (files.size === 1 && files.has(`${project}-${issue}-review-${kind}-candidate.md`)) return { issue, kind };
}
// 役名は「懐疑役」「「懐疑役」」（懐疑役）のように括弧・引用で囲まれても同じ役として読む。
const openQuote = "「『【［\\[（(“\"'`";
const closeQuote = "」』】］\\]）)”\"'`";
function roleNamed(description: string, prompt: string, name: string, english: RegExp): boolean {
	const inDescription = new RegExp(`(?:^|[：:\\s・${openQuote}])${name}(?=$|[：:\\s・${closeQuote}])`);
	const inPrompt = new RegExp(`(?:^|[。\\n])\\s*あなたは[^。\\n]{0,48}${name}[${closeQuote}]*(?:です|として)`);
	return inDescription.test(description) || english.test(description) || inPrompt.test(prompt);
}
function parsedTool(block: Record<string, unknown>): Tool | undefined {
	const id = string(block.id);
	if (!id || !isObject(block.input)) return;
	if (block.name === "Bash" && typeof block.input.command === "string") {
		const command = block.input.command.trim();
		// 単独実行と、確定行を作らない固定の付帯操作だけを認識する。
		const phaseStatement = command
			.replace(/^cd[ \t]+(?:[A-Za-z0-9_./-]+|"[A-Za-z0-9_./ -]+"|"\$[A-Za-z_][A-Za-z0-9_]*")[ \t]*&&[ \t]*/, "")
			.replace(/;[ \t]*echo[ \t]+(?:"rc=\$\?"|rc=\$\?)[ \t]*$/, "");
		const transition = phaseCommand.exec(phaseStatement);
		const [, issue = "", value = ""] = transition ?? [];
		if (
			transition &&
			!/(?:^|\s)--help(?:\s|$)/.test(phaseStatement) &&
			shellArgs.test(phaseStatement.slice(transition[0].length))
		)
			return { id, tag: "transition", issue, value, expected: `${issue}:${value}` };
		const codex = codexCommand.exec(command);
		if (codex && codexArgs.test(command.slice(codex[0].length))) {
			const [, , window = "", stage, number = ""] = codex;
			return {
				id,
				tag: "codex",
				issue: number,
				value: stage === "spec" ? "designing" : "implementing",
				expected: window,
			};
		}
	}
	if (block.name !== "Agent" && block.name !== "Task") return;
	const description = string(block.input.description) ?? "";
	const prompt = string(block.input.prompt) ?? "";
	const skeptic = roleNamed(description, prompt, "懐疑役", /^skeptic(?:$|[\s:])/i);
	const verifier = roleNamed(description, prompt, "検証役", /\bverifier\b/i);
	let role: ReviewRole = "unknown";
	if (skeptic !== verifier) role = skeptic ? "skeptic" : "verifier";
	const subtype = block.input.subagent_type;
	if (subtype !== "harness-implementer" && subtype !== "discord-loop-engine:harness-implementer")
		return { id, tag: "agent", role, reviewJob: agentReviewJob(prompt) };

	const matches = new Map<string, NonNullable<AgentTool["delegation"]>>();
	for (const [, stage, number] of prompt.matchAll(/\/\.harness\/prompt-(spec|impl)-([1-9][0-9]*)\.md\b/g)) {
		if (number)
			matches.set(`${stage}:${number}`, { phase: stage === "spec" ? "design" : "implementation", issue: number });
	}
	return {
		id,
		tag: "agent",
		role,
		replacement: true,
		delegation: matches.size === 1 ? matches.values().next().value : undefined,
	};
}

function parsedResult(block: Record<string, unknown>): Result | undefined {
	const id = string(block.tool_use_id);
	if (!id) return;
	const phases = new Set<string>();
	const codex = new Set<string>();
	const agents = new Set<string>();
	for (const line of userText(block.content).split("\n")) {
		const phase = successLine.exec(line.trim());
		if (phase) phases.add(`${phase[1]}:${phase[2]}`);
		const started = codexLine.exec(line.trim());
		if (started?.[1]) codex.add(started[1]);
		const agent = agentLine.exec(line);
		if (agent?.[1]) agents.add(agent[1]);
	}
	return { id, failed: block.is_error !== undefined && block.is_error !== false, phases, codex, agents };
}

function slashInvocation(text: string, skill: "issue-loop" | "concierge") {
	const command = `discord-loop-engine:${skill}`;
	const leading = text.trimStart().replace(new RegExp(`^<command-message>/?${command}</command-message>\\s*`), "");
	return leading.startsWith(`<command-name>/${command}</command-name>`);
}

// 実ログの窓口の定期チェックは、schedule_wakeup で届く isMeta の自由文（「…定期…チェック」）。
// 文面は版で違うため、起床元と先頭行の「定期」「チェック」が揃うものだけ数え、ほかは推測しない。
function scheduledCheck(row: Record<string, unknown>, text: string): boolean {
	const head = text.trimStart().split("\n", 1)[0]?.slice(0, 80) ?? "";
	return row.wakeupSource === "schedule_wakeup" && /定期[^\n]{0,12}チェック/.test(head);
}

function recordRules(value: string, evidence: Evidence) {
	const channel = /^\s*<channel\s+([^>]+)>\s*/.exec(value);
	let kind: string;
	let body: string;
	const dleChannel = /\bsource="(?:plugin:[^":\s]+:)?dle"/.test(channel?.[1] ?? "");
	const content = dleChannel ? value.slice(channel?.[0].length).replace(/\s*<\/channel>\s*$/, "") : value;
	if (dleChannel && /\bkind="rules"/.test(channel?.[1] ?? "")) {
		kind = "channel";
		body = content;
	} else {
		const wrapper = /^(現在の仮ルール（learnings\/rules\.md）:|仮ルールが更新されました:)[ \t]*\r?\n/.exec(content);
		if (!wrapper) return;
		kind = wrapper[1] === "仮ルールが更新されました:" ? "update" : "delivery";
		body = content.slice(wrapper[0].length);
	}
	const total = evidence.rules[kind] ?? { messages: 0, characters: 0, bytes: 0 };
	total.messages++;
	for (const _character of body) total.characters++;
	total.bytes += Buffer.byteLength(body, "utf8");
	evidence.rules[kind] = total;
}

// ターンを切る入力か。実ログでは engine の channel 依頼は isMeta 付きの peer 行
// （本文が <channel source=…）。サブエージェントの結果通知（[Subagent hand-back]）は
// 「isMeta・peer で本文が <channel で始まらない」構造で見分け、本文の部分一致は使わない
// （引用しただけの入力を境界から外さないため）。タスク通知（turnOrigin=task_notification、
// または <task-notification> 始まり）は同じ工程の続きなので切らない。
function startsTurn(row: Record<string, unknown>, text: string): boolean {
	const body = text.trim();
	if (!body) return false;
	if (row.turnOrigin === "task_notification") return false;
	if (body.startsWith("<task-notification>")) return false;
	if (row.isMeta !== true) return true;
	return row.turnOrigin === "peer" && body.startsWith("<channel source=");
}

export function parseEvent(
	row: Record<string, unknown> | undefined,
	layout: Layout,
	hasParent: boolean,
	window: { from: number; until: number },
	diagnostics: Diagnostics,
	evidence: Evidence,
): Event | undefined {
	if (!row) return { kind: "gap" };
	if (row.type !== "user" && row.type !== "assistant") return;
	const at = timestamp(row.timestamp);
	const inWindow = at >= window.from && at < window.until;
	const identity = actor(row, layout, hasParent);
	const common = { at, identity, cwd: absolutePath(row.cwd) };
	const content = contentOf(row);
	const blocks = Array.isArray(content) ? content.filter(isObject) : [];
	if (row.type === "user") {
		const text = userText(content);
		if (inWindow) {
			if (typeof content === "string") recordRules(content, evidence);
			else
				for (const block of blocks) {
					if (block.type === "text" && typeof block.text === "string") recordRules(block.text, evidence);
				}
		}
		const compact = row.isCompactSummary === true;
		const origin = readOrigin(row);
		const start = !compact && slashInvocation(text, "issue-loop") && issueLoopStart(row, content) ? origin : undefined;
		const concierge =
			!compact &&
			origin === "scheduled" &&
			(row.isMeta === true ? scheduledCheck(row, text) : slashInvocation(text, "concierge"))
				? origin
				: undefined;
		return {
			...common,
			kind: "user",
			compact,
			start,
			concierge,
			boundary: startsTurn(row, text),
			results: blocks.filter((block) => block.type === "tool_result").flatMap((block) => parsedResult(block) ?? []),
		};
	}
	const message = isObject(row.message) ? row.message : undefined;
	const tools = blocks.filter((block) => block.type === "tool_use").flatMap((block) => parsedTool(block) ?? []);
	const work = workOf(content);
	const complete = message?.stop_reason === "end_turn" || message?.stop_reason === "stop_sequence";
	const event: Event = {
		...common,
		kind: "assistant",
		tools,
		work: work.work,
		damaged: content !== undefined && work.damaged,
		complete,
	};
	const model = string(message?.model);
	if (model === "<synthetic>") {
		count(diagnostics, "syntheticRows");
		return event;
	}
	const usage = parseUsage(message?.usage);
	const id = string(message?.id);
	if (!Number.isFinite(at)) {
		count(diagnostics, "invalidTimestamp");
		count(diagnostics, "unknownWindowRows");
	}
	if (!id) count(diagnostics, "missingId");
	if (!usage) {
		count(diagnostics, "invalidUsage");
		const raw = isObject(message?.usage) ? message.usage : {};
		const values = [
			raw.input_tokens,
			raw.cache_creation_input_tokens ?? 0,
			raw.cache_read_input_tokens ?? 0,
			raw.output_tokens ?? 0,
		];
		if (raw.input_tokens === undefined) count(diagnostics, "missingInputTokens");
		else if (values.some((value) => typeof value !== "number")) count(diagnostics, "nonNumericTokens");
		else if (values.some((value) => Number(value) < 0)) count(diagnostics, "negativeTokens");
		else if (values.some((value) => !Number.isInteger(value))) count(diagnostics, "fractionalTokens");
		else count(diagnostics, "unsafeTokens");
	}
	if (!id || !usage || !Number.isFinite(at)) {
		count(diagnostics, "excludedRows");
		if (Number.isFinite(at)) count(diagnostics, inWindow ? "windowExcludedRows" : "outsideExcludedRows");
		return event;
	}
	const raw = message?.usage;
	const compensated = isObject(raw)
		? ["cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].filter((name) => raw[name] == null)
				.length
		: 0;
	event.usage = { id, model, usage, compensated };
	return event;
}

const namespaceKey = (layout: Layout, id?: string) => JSON.stringify([layout.namespace, layout.session, id]);

function agentLinks(logs: Log[], evidence: Evidence): Map<Log, Link> {
	const children = new Map<string, Log>();
	const matches = new Map<Log, Link[]>();
	for (const log of logs) {
		if (log.layout.kind === "subagent") children.set(namespaceKey(log.layout, log.layout.agent), log);
	}
	for (const log of logs) {
		if (!log.stable) continue;
		const pending = new Map<string, number>();
		const used = new Set<string>();
		for (const event of log.events) {
			if (event.kind === "gap" || !Number.isFinite(event.at) || event.identity.actor === "unknown") {
				pending.clear();
				continue;
			}
			if (event.kind === "assistant") {
				for (const tool of event.tools) {
					if (tool.tag !== "agent" || used.has(tool.id)) continue;
					pending.set(tool.id, event.at);
					used.add(tool.id);
				}
			} else {
				for (const result of event.results) {
					const start = pending.get(result.id);
					pending.delete(result.id);
					if (start === undefined || start > event.at || result.failed) continue;
					const [agent] = result.agents;
					const child = result.agents.size === 1 ? children.get(namespaceKey(log.layout, agent)) : undefined;
					if (!child || child === log) {
						count(evidence.markers, "unmatchedAgentResults");
						continue;
					}
					const link = { log, id: result.id };
					const list = matches.get(child);
					if (list) list.push(link);
					else matches.set(child, [link]);
				}
			}
		}
	}
	const links = new Map<Log, Link>();
	for (const log of children.values()) {
		const [first, second] = matches.get(log) ?? [];
		if (first && !second) links.set(log, first);
		else count(evidence.markers, first ? "ambiguousAgents" : "unlinkedAgents");
	}
	return links;
}

function mergeProject(matches: ProjectMatch[]): ProjectMatch | undefined {
	const confirmed = matches.find((match) => match.scope === "dle");
	if (!confirmed) {
		const [first] = matches;
		const same =
			first?.scope === "unverified" &&
			first.project &&
			first.reason === "registered-path-only" &&
			matches.every((match) => match.scope === "unverified" && match.project === first.project);
		return same ? first : undefined;
	}
	if (
		matches.some(
			(match) =>
				match.scope === "out-of-scope" ||
				match.reason === "session-cwd-mismatch" ||
				(match.project && match.project !== confirmed.project),
		)
	)
		return;
	return confirmed;
}

type Window = { from: number; until: number };
type ProjectLookup = (id: string | undefined, cwd: string | undefined) => ProjectMatch;

export function collect(
	logs: Log[],
	projectOf: ProjectLookup,
	evidence: Evidence,
	window: Window,
	accept: (call: Candidate) => void,
) {
	const links = agentLinks(logs, evidence);
	const logByParent = new Map<string, Log>();
	for (const log of logs) {
		if (log.layout.kind === "main" && log.stable) logByParent.set(namespaceKey(log.layout), log);
	}
	const parentProjects = new Map<Log, ProjectMatch | undefined>();
	const launches = new Map<Log, Map<string, PendingAgent>>();
	const active = new Set<Log>();
	const resolved = new Set<Log>();
	const apply = (log: Log) => {
		if (resolved.has(log) || active.has(log)) return;
		active.add(log);
		const link = links.get(log);
		if (link) apply(link.log);
		const launch = link ? launches.get(link.log)?.get(link.id) : undefined;
		const parent = logByParent.get(namespaceKey(log.layout));
		if (parent && parent !== log) apply(parent);
		// 確認済みでなくても、登録パスだけの一致（unverified）は子へ引き継ぐ。cwd を持たない子が unknown に落ちるのを防ぐ。
		const inheritedProject =
			launch?.project.scope === "dle"
				? launch.project
				: (parent && parentProjects.get(parent)) ||
					(launch?.project.scope === "unverified" && launch.project.project ? launch.project : undefined);
		if (log.layout.kind === "main") {
			const matches = log.events.flatMap((event) =>
				event.kind !== "gap" && event.identity.actor === "main" && event.cwd
					? [projectOf(event.identity.session, event.cwd)]
					: [],
			);
			parentProjects.set(log, mergeProject(matches));
		}
		const byId = new Map<string, PendingAgent>();
		launches.set(log, byId);
		readTimeline(log, launch, inheritedProject, projectOf, evidence, window, byId, accept);
		active.delete(log);
		resolved.add(log);
	};
	for (const log of logs) apply(log);
}

function readTimeline(
	log: Log,
	launch: PendingAgent | undefined,
	inherited: ProjectMatch | undefined,
	projectOf: ProjectLookup,
	evidence: Evidence,
	window: Window,
	agents: Map<string, PendingAgent>,
	accept: (call: Candidate) => void,
) {
	const fallback = log.layout.kind === "subagent" && !launch ? "unlinked-agent" : "no-boundary";
	const pending = new Map<string, { tool: PhaseTool; at: number }>();
	const transitions = new Map<string, PhaseTool>();
	const agentReviews = new Map<string, Review>();
	const clearMarkers = () => {
		pending.clear();
		transitions.clear();
		agentReviews.clear();
	};
	const used = new Set<string>();
	let activity = state(fallback);
	let sawAssistant = false;
	if (launch) {
		const { work, tick } = launch.activity;
		const delegation = launch.tool.delegation;
		let ownWork: Work | undefined;
		if (launch.reviewWork) ownWork = launch.reviewWork;
		else if (delegation && (!work || work.issue === delegation.issue)) ownWork = delegation;
		else if (!launch.tool.replacement && work)
			ownWork = { ...work, role: launch.tool.role === "unknown" ? work.role : launch.tool.role };
		activity = {
			work: ownWork,
			tick: launch.tool.replacement ? undefined : tick,
			at: launch.at,
			reason: ownWork || (!launch.tool.replacement && tick) ? "agent-invocation" : "unverified-agent-work",
		};
		if (ownWork?.review && ownWork.role !== undefined && (launch.reviewWork || work?.role === undefined))
			ownWork.review.trials.set(launch, ownWork.role);
	}
	for (const event of log.events) {
		if (event.kind === "gap") {
			if (activity.tick) activity.tick.damaged = true;
			activity = state("damaged-boundary");
			clearMarkers();
			continue;
		}
		const valid = log.stable && Number.isFinite(event.at) && event.identity.actor !== "unknown";
		const inWindow = event.at >= window.from && event.at < window.until;
		const isChild = log.layout.kind === "subagent";
		const project =
			(event.identity.actor === "subagent" && inherited) ||
			projectOf(event.identity.session, isChild ? undefined : event.cwd);
		const mode = project.project?.mode;
		if (!valid) {
			if (activity.tick) activity.tick.damaged = true;
			activity = state("damaged-boundary");
			clearMarkers();
		}
		if (event.kind === "user") {
			if (!valid) continue;
			const origin = mode === "concierge" ? event.concierge : mode === "native" ? undefined : event.start;
			if (origin !== undefined && event.identity.actor === "main") {
				const tick = {
					at: event.at,
					origin,
					concierge: mode === "concierge",
					work: false,
					completeAt: undefined,
					mixed: false,
					damaged: false,
				};
				activity = { tick, at: event.at, reason: "tick-start" };
				if (inWindow) count(evidence.markers, `tickStarts_${origin}`);
				clearMarkers();
			} else if (event.compact || (event.boundary && (sawAssistant || !launch))) {
				if (activity.tick && activity.tick.completeAt === undefined) activity.tick.mixed = true;
				activity = state(event.compact ? "compact-boundary" : fallback);
				if (inWindow && event.compact) count(evidence.markers, "compact");
				clearMarkers();
			}
			for (const result of event.results) {
				const marker = pending.get(result.id);
				pending.delete(result.id);
				if (!marker || marker.at > event.at) continue;
				const tool = marker.tool;
				const matched = tool.tag === "transition" ? result.phases : result.codex;
				if (result.failed || matched.size !== 1 || !matched.has(tool.expected)) {
					if (inWindow) count(evidence.markers, result.failed ? "failedWorkMarkers" : "unconfirmedWorkMarkers");
					continue;
				}
				transitions.set(`${tool.issue}:${tool.value}`, tool);
			}
			if (pending.size) continue;
			const [transition] = transitions.values();
			if (transition && transitions.size === 1) {
				const phase = phaseByTransition.get(transition.value);
				const review: Review | undefined =
					phase === "review"
						? { kind: transition.value === "spec-review" ? "spec" : "impl", trials: new Map() }
						: undefined;
				const tick = activity.tick;
				if (tick) tick.work = true;
				activity = {
					tick: phase ? tick : undefined,
					work: phase ? { phase, issue: transition.issue, review } : undefined,
					at: event.at,
					reason: phase ? (transition.tag === "codex" ? "work-start" : "phase-transition") : "other-transition",
				};
				if (inWindow) count(evidence.markers, phase ? `confirmed_${transition.value}` : "otherPhaseTransitions");
			} else if (transitions.size > 1) {
				if (activity.tick) activity.tick.work = true;
				activity = state("conflicting-transitions");
				if (inWindow) count(evidence.markers, "conflictingTransitions");
			}
			transitions.clear();
			continue;
		}
		sawAssistant = true;
		let current = activity;
		if (activity.at > event.at) current = state("out-of-order-boundary");
		else if (pending.size) current = state("pending-transition");
		else if (activity.work && event.tools.some((tool) => tool.tag !== "agent" && tool.issue !== activity.work?.issue))
			current = state("ambiguous-issue");
		if (event.usage) accept({ ...event.usage, at: event.at, identity: event.identity, project, activity: current });
		if (!valid) continue;
		if (current.tick && event.identity.actor === "main") {
			current.tick.work ||= event.work;
			current.tick.damaged ||= event.damaged;
			current.tick.completeAt = event.complete ? event.at : undefined;
		}
		for (const tool of event.tools) {
			if (used.has(tool.id)) continue;
			used.add(tool.id);
			if (tool.tag === "agent") {
				const reviewWork =
					tool.reviewJob && mode !== "concierge"
						? reviewForAgent(tool.reviewJob, tool.role, current.work, agentReviews)
						: undefined;
				agents.set(tool.id, { tool, at: event.at, project, activity: current, reviewWork });
			} else if (mode !== "concierge") pending.set(tool.id, { tool, at: event.at });
		}
	}
	if (pending.size) count(evidence.markers, "unmatchedWorkMarkers", pending.size);
}

function reviewForAgent(
	job: NonNullable<AgentTool["reviewJob"]>,
	role: ReviewRole,
	work: Work | undefined,
	reviews: Map<string, Review>,
): Work {
	const key = `${job.issue}:${job.kind}`;
	let review = work?.issue === job.issue && work.review?.kind === job.kind ? work.review : reviews.get(key);
	if (!review) {
		review = { kind: job.kind, trials: new Map() };
		reviews.set(key, review);
	}
	return { phase: "review", issue: job.issue, review, role };
}

export function phaseOf(activity: Activity): Phase {
	return activity.work?.phase ?? (activity.tick ? "patrol" : "unknown");
}
