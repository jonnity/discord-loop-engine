import {
	type Actor,
	type Candidate,
	collect,
	type Evidence,
	type Log,
	type Phase,
	parseEvent,
	phaseOf,
} from "./phase-usage-evidence.ts";
import {
	context,
	count,
	type Diagnostics,
	InputError,
	options,
	readRows,
	type Scope,
	sources,
	usageHelp,
} from "./phase-usage-input.ts";
import { addUsage, type Usage } from "./usage-summary.ts";

const quarterHour = 15 * 60 * 1000;
const problemKeys = [
	"unreadableDirectories",
	"unreadableEntries",
	"unreadableFiles",
	"nonRegularFiles",
	"noInputs",
	"symlinks",
	"appendedFiles",
	"modifiedFiles",
	"truncatedFiles",
	"replacedFiles",
	"invalidUtf8",
	"invalidJson",
	"invalidRow",
	"partialTails",
	"oversizedLines",
	"excludedRows",
	"conflictIds",
] as const;

type Model = "opus" | "sonnet" | "haiku" | "other" | "unknown";
type Call = {
	at: number;
	usage: Usage;
	project: string;
	actor: Actor;
	phase: Phase;
	scope: Scope;
	model: Model;
	projectReason: string;
	actorReason: string;
	phaseReason: string;
	scopeReason: string;
	activity: Candidate["activity"];
};
const zero = (): Usage => ({ input: 0, cacheCreation: 0, cacheRead: 0, output: 0, calls: 0 });
const weighted = (value: Usage) =>
	100n * BigInt(value.input) +
	125n * BigInt(value.cacheCreation) +
	10n * BigInt(value.cacheRead) +
	500n * BigInt(value.output);
const decimal = (value: bigint) => `${value / 100n}.${(value % 100n).toString().padStart(2, "0")}`;
const contextSize = ({ input, cacheCreation, cacheRead }: Usage) =>
	BigInt(input) + BigInt(cacheCreation) + BigInt(cacheRead);
type Totals = ReturnType<typeof totals>;
function totals({ calls, ...usage }: Usage) {
	return {
		calls,
		usage,
		weighted: decimal(weighted({ calls, ...usage })),
		averageContext: calls ? Number(contextSize({ calls, ...usage })) / calls : null,
	};
}

function unique<T>(values: (T | undefined)[]) {
	const positive = new Set(values.filter((value): value is T => value !== undefined));
	return { value: positive.size === 1 ? positive.values().next().value : undefined, conflict: positive.size > 1 };
}

function representative(
	rows: Candidate[],
	window: { from: number; until: number },
	diagnostics: Diagnostics,
): Call | undefined {
	const first = rows[0];
	if (!first) return;
	const model = unique(rows.map((row) => row.model));
	const session = unique(rows.map((row) => row.identity.session));
	const actor = unique(rows.map((row) => row.identity.actorKey));
	const usage = first.usage;
	if (
		model.conflict ||
		session.conflict ||
		actor.conflict ||
		rows.some(
			(row) =>
				row.usage.input !== usage.input ||
				row.usage.cacheCreation !== usage.cacheCreation ||
				row.usage.cacheRead !== usage.cacheRead ||
				row.usage.output !== usage.output,
		)
	) {
		count(diagnostics, "conflictIds");
		count(diagnostics, "conflictRows", rows.length);
		if (rows.some((row) => row.at >= window.from && row.at < window.until)) count(diagnostics, "windowConflictIds");
		return;
	}
	count(diagnostics, "duplicateRows", rows.length - 1);
	const at = rows.reduce((earliest, row) => Math.min(earliest, row.at), first.at);
	if (at < window.from || at >= window.until) {
		count(diagnostics, "outsideWindow");
		return;
	}
	const earliest = rows.filter((row) => row.at === at);
	const project = unique(rows.map((row) => row.project.project?.project));
	const earliestProject = (
		earliest.find((row) => row.project.scope === "dle") ?? earliest.find((row) => row.project.project)
	)?.project;
	const scope = unique(earliest.map((row) => (row.project.scope === "unverified" ? undefined : row.project.scope)));
	const scopeConflict = scope.conflict || (scope.value === "out-of-scope" && project.value !== undefined);
	const phase = unique(
		earliest.map((row) => {
			const value = phaseOf(row.activity);
			return value === "unknown" ? undefined : value;
		}),
	);
	const activity = earliest.find((row) => phaseOf(row.activity) === phase.value)?.activity;
	const agreement =
		activity &&
		earliest.every((row) => {
			const other = row.activity;
			return (
				phaseOf(other) === "unknown" ||
				(other.work?.issue === activity.work?.issue && other.work?.review?.kind === activity.work?.review?.kind)
			);
		});
	const knownActor = earliest.find((row) => row.identity.actor !== "unknown")?.identity;
	const actorConflict = earliest.some(
		(row) => row.identity.actorReason === "actor-conflict" || row.identity.actorReason === "session-layout-mismatch",
	);
	const chosenActivity = agreement ? activity : undefined;
	const phaseConflict = phase.conflict || (activity !== undefined && !agreement);
	count(
		diagnostics,
		"compensatedFields",
		earliest.reduce((min, row) => Math.min(min, row.compensated), 3),
	);
	return {
		at,
		usage,
		project: !project.conflict && !scopeConflict ? (earliestProject?.project?.project ?? "unknown") : "unknown",
		actor: actorConflict ? "unknown" : (knownActor?.actor ?? "unknown"),
		phase: chosenActivity ? phaseOf(chosenActivity) : "unknown",
		scope: project.conflict || scopeConflict ? "unverified" : (scope.value ?? "unverified"),
		model: modelFamily(model.value),
		projectReason:
			project.conflict || scopeConflict
				? "conflicting-candidates"
				: (earliestProject?.reason ?? earliest[0]?.project.reason ?? "missing-cwd"),
		actorReason: actorConflict
			? "actor-conflict"
			: (knownActor?.actorReason ?? earliest[0]?.identity.actorReason ?? "unknown-layout"),
		phaseReason: phaseConflict
			? "conflicting-candidates"
			: (chosenActivity?.reason ?? earliest[0]?.activity.reason ?? "no-boundary"),
		scopeReason:
			project.conflict || scopeConflict
				? "conflicting-candidates"
				: (earliest.find((row) => row.project.scope === scope.value)?.project.reason ??
					earliestProject?.reason ??
					earliest[0]?.project.reason ??
					"missing-cwd"),
		activity: chosenActivity ?? { at, reason: "unknown" },
	};
}

function modelFamily(model: string | undefined): Model {
	if (!model) return "unknown";
	for (const family of ["opus", "sonnet", "haiku"] as const) {
		if (new RegExp(`^(?:claude-(?:[0-9.]+-)?)?${family}(?:-|$)`, "i").test(model)) return family;
	}
	return "other";
}

type Groups = Map<string, Usage>;
function group(groups: Groups, name: string, usage: Usage) {
	let value = groups.get(name);
	if (!value) {
		value = zero();
		groups.set(name, value);
	}
	addUsage(value, usage);
}
const byKey = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const sumGroups = (groups: Groups) => Object.fromEntries(byKey(groups).map(([key, usage]) => [key, totals(usage)]));
const initialized = (keys: string[]): Groups => new Map(keys.map((key) => [key, zero()]));

class Summary {
	total = zero();
	cells = new Map<string, { project: string; actor: Actor; phase: Phase; usage: Usage }>();
	axes = {
		project: initialized(["unknown"]),
		actor: initialized(["main", "subagent", "unknown"]),
		phase: initialized(["design", "implementation", "review", "patrol", "unknown"]),
		model: initialized(["opus", "sonnet", "haiku", "other", "unknown"]),
	};
	buckets = new Map<number, Usage>();
	reasons = {
		project: new Map<string, Usage>(),
		actor: new Map<string, Usage>(),
		phase: new Map<string, Usage>(),
		scope: new Map<string, Usage>(),
	};

	add(call: Call) {
		const { project, actor, phase, model, usage } = call;
		addUsage(this.total, usage);
		const key = JSON.stringify([project, actor, phase]);
		let cell = this.cells.get(key);
		if (!cell) {
			cell = { project, actor, phase, usage: zero() };
			this.cells.set(key, cell);
		}
		addUsage(cell.usage, usage);
		for (const axis of ["project", "actor", "phase", "model"] as const)
			group(this.axes[axis], { project, actor, phase, model }[axis], usage);
		const at = Math.floor(call.at / quarterHour) * quarterHour;
		const bucket = this.buckets.get(at);
		if (bucket) addUsage(bucket, usage);
		else this.buckets.set(at, { ...usage });
		group(this.reasons.project, call.projectReason, usage);
		group(this.reasons.actor, call.actorReason, usage);
		group(this.reasons.phase, call.phaseReason, usage);
		group(this.reasons.scope, call.scopeReason, usage);
	}

	build(window: { from: number; until: number }) {
		const timeBuckets = [];
		for (let at = Math.floor(window.from / quarterHour) * quarterHour; at < window.until; at += quarterHour)
			timeBuckets.push({ from: new Date(at).toISOString(), totals: totals(this.buckets.get(at) ?? zero()) });
		const coverage = (axis: Groups) => {
			const unknown = axis.get("unknown") ?? zero();
			const all = weighted(this.total);
			return {
				unknown: totals(unknown),
				knownShare: this.total.calls ? (this.total.calls - unknown.calls) / this.total.calls : null,
				weightedKnownShare: all ? Number(all - weighted(unknown)) / Number(all) : null,
			};
		};
		return {
			totals: totals(this.total),
			breakdown: byKey(this.cells).map(([, { usage, ...cell }]) => ({ ...cell, totals: totals(usage) })),
			subtotals: {
				project: sumGroups(this.axes.project),
				actor: sumGroups(this.axes.actor),
				phase: sumGroups(this.axes.phase),
				model: sumGroups(this.axes.model),
			},
			timeBuckets,
			coverage: {
				project: coverage(this.axes.project),
				actor: coverage(this.axes.actor),
				phase: coverage(this.axes.phase),
				model: coverage(this.axes.model),
				reasons: {
					project: sumGroups(this.reasons.project),
					actor: sumGroups(this.reasons.actor),
					phase: sumGroups(this.reasons.phase),
					scope: sumGroups(this.reasons.scope),
				},
			},
		};
	}
}

function distribution(values: Usage[]) {
	const weights = values.map(weighted).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const lower = weights[Math.floor((weights.length - 1) / 2)];
	const upper = weights[Math.floor(weights.length / 2)];
	const p90 = weights[Math.ceil(weights.length * 0.9) - 1];
	const total = zero();
	for (const value of values) addUsage(total, value);
	return {
		samples: weights.length,
		totals: totals(total),
		medianWeighted:
			lower === undefined || upper === undefined
				? null
				: `${decimal((lower + upper) / 2n)}${(lower + upper) % 2n ? "5" : ""}`,
		p90Weighted: p90 === undefined ? null : decimal(p90),
	};
}

class Investigation {
	patrolOrigins = initialized(["wake", "scheduled", "manual", "unknown"]);
	contextBands = new Map<string, Usage>();
	observedMainContextBands = new Map<string, Usage>();
	tickCosts = new Map<NonNullable<Candidate["activity"]["tick"]>, Usage>();
	reviewKinds = initialized(["spec", "impl"]);
	reviewRoles = initialized(["skeptic", "verifier", "unknown", "coordination"]);
	reviewCosts = new Map<NonNullable<NonNullable<Candidate["activity"]["work"]>["review"]>, Usage>();

	add(call: Call, window: { from: number; until: number }) {
		const tick = call.activity.tick;
		if (tick && call.actor === "main") {
			const size = contextSize(call.usage);
			const band = size < 150000n ? "below-150k" : size <= 300000n ? "150k-to-300k" : "above-300k";
			if (call.phase === "patrol") {
				const key = `${band}:${tickClass(tick, window)}`;
				group(this.observedMainContextBands, key, call.usage);
				if (call.scope === "dle" && !tick.concierge) group(this.contextBands, key, call.usage);
			}
			if (call.scope === "dle") {
				const cost = this.tickCosts.get(tick) ?? zero();
				addUsage(cost, call.usage);
				this.tickCosts.set(tick, cost);
			}
		}
		if (call.phase === "patrol" && tick) group(this.patrolOrigins, tick.origin, call.usage);
		const work = call.activity.work;
		if (call.phase === "review" && work?.review) {
			group(this.reviewKinds, work.review.kind, call.usage);
			group(this.reviewRoles, call.actor === "main" ? "coordination" : (work.role ?? "unknown"), call.usage);
			const cost = this.reviewCosts.get(work.review) ?? zero();
			addUsage(cost, call.usage);
			this.reviewCosts.set(work.review, cost);
		}
	}

	build(evidence: Evidence, window: { from: number; until: number }) {
		const ticks = new Map<string, Usage[]>();
		const conciergeChecks = new Map<string, Usage[]>();
		for (const [tick, cost] of this.tickCosts) {
			const key = `${tick.origin}:${tickClass(tick, window)}`;
			const target = tick.concierge ? conciergeChecks : ticks;
			const group = target.get(key) ?? [];
			group.push(cost);
			target.set(key, group);
		}
		const attempts = new Map<string, Usage[]>();
		const launches: Diagnostics = {};
		for (const [review, cost] of this.reviewCosts) {
			if (!review.trials.size) {
				count(evidence.markers, "reviewWithoutLinkedLaunch");
				continue;
			}
			const group = attempts.get(review.kind) ?? [];
			group.push(cost);
			attempts.set(review.kind, group);
			for (const role of review.trials.values()) count(launches, role);
		}
		return {
			...evidence,
			patrol: {
				origins: sumGroups(this.patrolOrigins),
				contextBands: sumGroups(this.contextBands),
				observedMainContextBands: sumGroups(this.observedMainContextBands),
				ticks: Object.fromEntries(byKey(ticks).map(([key, values]) => [key, distribution(values)])),
				conciergeChecks: Object.fromEntries(byKey(conciergeChecks).map(([key, values]) => [key, distribution(values)])),
			},
			review: {
				kinds: sumGroups(this.reviewKinds),
				roles: sumGroups(this.reviewRoles),
				launches,
				attempts: Object.fromEntries(byKey(attempts).map(([key, values]) => [key, distribution(values)])),
			},
		};
	}
}

function tickClass(tick: NonNullable<Candidate["activity"]["tick"]>, window: { from: number; until: number }) {
	if (tick.at < window.from || (tick.completeAt !== undefined && tick.completeAt >= window.until)) return "window-edge";
	if (tick.damaged || tick.completeAt === undefined) return "incomplete";
	if (tick.mixed) return "mixed";
	return tick.work ? "active" : "idle";
}

function summarize(window: ReturnType<typeof options>) {
	const projectOf = context(window.context);
	const diagnostics: Diagnostics = Object.fromEntries(
		[
			...problemKeys,
			"emptyDirectories",
			"emptyFiles",
			"filesFound",
			"filesRead",
			"invalidTimestamp",
			"invalidUsage",
			"missingId",
			"unknownWindowRows",
			"windowExcludedRows",
			"outsideExcludedRows",
			"conflictRows",
			"windowConflictIds",
			"duplicateRows",
			"outsideWindow",
			"syntheticRows",
			"compensatedFields",
			"missingInputTokens",
			"nonNumericTokens",
			"negativeTokens",
			"fractionalTokens",
			"unsafeTokens",
		].map((key) => [key, 0]),
	);
	const evidence: Evidence = { markers: {}, rules: {} };
	const files = sources(window.root, diagnostics);
	const parents = new Set(
		files
			.filter(({ layout }) => layout.kind === "main")
			.map(({ layout }) => JSON.stringify([layout.namespace, layout.session])),
	);
	const logs = files.map((source): Log => {
		const { layout } = source;
		const hasParent = parents.has(JSON.stringify([layout.namespace, layout.session]));
		const events: Log["events"] = [];
		const stable = readRows(source, diagnostics, (row) => {
			const event = parseEvent(row, layout, hasParent, window, diagnostics, evidence);
			if (event) events.push(event);
		});
		return { layout, events, stable };
	});
	if (!files.length || diagnostics.emptyFiles === files.length) count(diagnostics, "noInputs");
	const candidates = new Map<string, Candidate[]>();
	collect(logs, projectOf, evidence, window, (call) => {
		const rows = candidates.get(call.id);
		if (rows) rows.push(call);
		else candidates.set(call.id, [call]);
	});
	const all = new Summary();
	const scopes: Record<Scope, Summary> = {
		dle: new Summary(),
		unverified: new Summary(),
		"out-of-scope": new Summary(),
	};
	const investigation = new Investigation();
	for (const rows of candidates.values()) {
		const call = representative(rows, window, diagnostics);
		if (!call) continue;
		all.add(call);
		scopes[call.scope].add(call);
		investigation.add(call, window);
	}
	return {
		schemaVersion: 1,
		methodVersion: "claude-phase-usage-v1",
		from: new Date(window.from).toISOString(),
		until: new Date(window.until).toISOString(),
		...all.build(window),
		scopes: {
			dle: scopes.dle.build(window),
			unverified: scopes.unverified.build(window),
			"out-of-scope": scopes["out-of-scope"].build(window),
		},
		inputStatus: { complete: !problemKeys.some((key) => diagnostics[key]), ...diagnostics },
		evidence: investigation.build(evidence, window),
	};
}

const tokenHeaders = "呼出し | 入力 | cache 書込 | cache 読込 | 出力 | 換算 | 平均文脈";
const cells = (value: Totals) =>
	[
		value.calls,
		value.usage.input,
		value.usage.cacheCreation,
		value.usage.cacheRead,
		value.usage.output,
		value.weighted,
		value.averageContext ?? "—",
	].join(" | ");
const share = (ratio: number | null) => (ratio === null ? "—" : `${(100 * ratio).toFixed(1)}%`);
function markdown(report: ReturnType<typeof summarize>) {
	const table = (labels: string, rows: string[]) => [
		`| ${labels} | ${tokenHeaders} |`,
		`|${Array.from({ length: labels.split(" | ").length + 7 }, () => "---").join("|")}|`,
		...rows,
		"",
	];
	const lines = [
		"# Claude トークン消費",
		"",
		`期間 [${report.from}, ${report.until})`,
		"",
		report.inputStatus.complete ? "入力状態 **完備**" : "入力状態 **不完全**。以下の数値は読み取れた範囲の集計です。",
		"",
		...table("範囲", [
			`| 全体 | ${cells(report.totals)} |`,
			...Object.entries(report.scopes).map(([scope, value]) => `| ${scope} | ${cells(value.totals)} |`),
		]),
	];
	for (const [scope, data] of [["all", report], ...Object.entries(report.scopes)] as const) {
		lines.push(
			`## ${scope}`,
			"",
			...table(
				"プロジェクト | 主体 | 工程",
				data.breakdown.map(
					({ project, actor, phase, totals }) => `| ${project} | ${actor} | ${phase} | ${cells(totals)} |`,
				),
			),
			...table(
				"軸 | 小計",
				Object.entries(data.subtotals).flatMap(([axis, values]) =>
					Object.entries(values).map(([key, totals]) => `| ${axis} | ${key} | ${cells(totals)} |`),
				),
			),
			...table(
				"不明の軸 | 照合済みの呼出し割合 | 照合済みの換算割合",
				(["project", "actor", "phase", "model"] as const).map((axis) => {
					const { unknown, knownShare, weightedKnownShare } = data.coverage[axis];
					return `| ${axis} | ${share(knownShare)} | ${share(weightedKnownShare)} | ${cells(unknown)} |`;
				}),
			),
			...table(
				"軸 | 帰属の根拠",
				Object.entries(data.coverage.reasons).flatMap(([axis, values]) =>
					Object.entries(values).map(([reason, totals]) => `| ${axis} | ${reason} | ${cells(totals)} |`),
				),
			),
			...table(
				"15 分枠の開始 UTC",
				data.timeBuckets.map(({ from, totals }) => `| ${from} | ${cells(totals)} |`),
			),
		);
	}
	lines.push(
		"## 入力診断",
		"",
		...Object.entries(report.inputStatus).map(([key, val]) => `- ${key} = ${val}`),
		"",
		"## 調査用の補助集計",
		"",
		"```json",
		JSON.stringify(report.evidence, null, 2),
		"```",
		"",
	);
	return lines.join("\n");
}

async function writeOutput(stream: typeof process.stdout | typeof process.stderr, value: string) {
	await new Promise<void>((resolve, reject) => {
		stream.once("error", reject);
		stream.write(value, (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

export async function runUsage(args: string[]) {
	try {
		if (args.length === 1 && args[0] === "--help") {
			await writeOutput(process.stdout, `${usageHelp}\n`);
			return 0;
		}
		const window = options(args);
		const report = summarize(window);
		await writeOutput(
			process.stdout,
			window.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : markdown(report),
		);
		return report.inputStatus.complete ? 0 : 3;
	} catch (error) {
		const message = error instanceof InputError ? error.message : "集計の入出力または整数加算に失敗しました";
		await writeOutput(process.stderr, `${message}\n`).catch(() => {});
		return error instanceof InputError ? 2 : 1;
	}
}
