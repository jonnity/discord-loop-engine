import "./isolate.ts";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readAttentionSnapshot, validTime } from "../src/attention-read.ts";
import { loadConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { type Attention, Ledger } from "../src/ledger.ts";
import { object } from "../src/notification-receipt.ts";
import { Rest } from "../src/rest.ts";
import { DEFAULT_REACTION_EMOJI } from "../src/route.ts";
import { waitForContent } from "./wait-file.ts";

const root = path.resolve(import.meta.dirname, "..");
const head = "a".repeat(40);
const media = path.join(root, "tests/harness/fixtures/media");
const video = path.join(media, "tiny.mp4");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const phase = path.join(root, "bin/harness-phase");
const fixtureEnv = { ...process.env };
for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"])
	delete fixtureEnv[key];

function processIdentity(pid: number) {
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	if (fields[0] === "Z" || fields[0] === "X") return undefined;
	// lstart の秒精度より細かい開始 tick を、PPID・PGID と同じ読み取りで得る。
	const started = fields[19];
	assert.ok(started && /^\d+$/.test(started), `PID ${pid} の開始 tick がありません`);
	return { parent: Number(fields[1]), group: Number(fields[2]), started };
}

async function waitForProcessExit(pid: number, started: string, deadline: AbortSignal) {
	while (processIdentity(pid)?.started === started) {
		if (deadline.aborted) assert.fail(`PID ${pid} (start=${started}) の終了待ちが期限切れ`);
		await delay(20);
	}
}

function killOwnedGroup(group: number, owned: ReadonlyMap<number, string>) {
	const hasLiveMember = [...owned].some(([pid, started]) => {
		const live = processIdentity(pid);
		return live?.started === started && live.group === group;
	});
	if (!hasLiveMember) return;
	try {
		process.kill(-group, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

for (const [target, signal, code] of [
	["parent", "SIGHUP", 129],
	["parent", "SIGTERM", 143],
	["group", "SIGINT", 130],
	["group", "SIGTERM", 143],
	["parent", "SIGKILL", 137],
] as const) {
	test(`#75 T4: パイプで実行中の harness-phase を中断する（${target}/${signal}）`, { timeout: 65000 }, async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			const home = mkdtempSync(path.join(os.tmpdir(), "dle75-signal-"));
			const temp = path.join(home, "tmp");
			const config = path.join(home, "harness.json");
			const input = path.join(home, "input.mp4");
			const pidFile = path.join(home, "converter");
			const log = path.join(home, "log");
			const bytes = readFileSync(video);
			mkdirSync(temp);
			writeFileSync(input, bytes);
			writeFileSync(config, JSON.stringify({ project: "test", repo: "example/project", notify: { envFiles: [] } }));
			const child = spawn(
				"bash",
				[
					"-o",
					"pipefail",
					"-c",
					'"$@" 2>phase.stderr | tee phase.stdout',
					"bash",
					phase,
					"3",
					"awaiting-merge",
					"--pr",
					"5",
					"--comment",
					"説明",
					"--file",
					input,
				],
				{
					detached: true,
					cwd: home,
					stdio: "ignore",
					env: {
						...fixtureEnv,
						DLE_HOME: home,
						DLE_SOCKET: path.join(home, "engine.sock"),
						CLAUDE_PROJECT_DIR: home,
						HARNESS_CONFIG: config,
						PATH: `${media}:${root}/tests/harness/fixtures:${process.env.PATH}`,
						TMPDIR: temp,
						PHASE_STUB: "1",
						MEDIA_MODE: "webm",
						CONVERT_MODE: "wait",
						MEDIA_PID: pidFile,
						MEDIA_LOG: log,
					},
				},
			);
			const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (code, signal) => resolve({ code, signal }));
			});
			const deadline = AbortSignal.timeout(20000);
			const group = child.pid;
			const owned = new Map<number, string>();
			try {
				assert.ok(group && group > 0);
				const leader = processIdentity(group);
				assert.equal(leader?.group, group);
				owned.set(group, leader.started);
				const converter = Number(await waitForContent(pidFile, { timeoutMs: 10000 }));
				assert.ok(Number.isSafeInteger(converter) && converter > 0);
				const converterIdentity = processIdentity(converter);
				assert.ok(converterIdentity);
				assert.equal(converterIdentity.group, group);
				const parent = converterIdentity.parent;
				const phaseIdentity = processIdentity(parent);
				assert.ok(phaseIdentity);
				assert.equal(phaseIdentity.parent, group);
				assert.equal(phaseIdentity.group, group);
				owned.set(parent, phaseIdentity.started);
				owned.set(converter, converterIdentity.started);
				assert.ok(readdirSync(temp).length > 0);
				process.kill(target === "group" ? -group : parent, signal);
				if (signal === "SIGKILL") {
					await waitForProcessExit(parent, phaseIdentity.started, deadline);
					assert.equal(processIdentity(converter)?.started, converterIdentity.started);
					assert.equal(processIdentity(converter)?.group, group);
					assert.ok(readdirSync(temp).length > 0);
					process.kill(converter, "SIGKILL");
				}
				const result = await Promise.race([exited, delay(20000, undefined, { signal: deadline, ref: false })]);
				assert.ok(result);
				if (target === "group" && result.signal) assert.equal(result.signal, signal);
				else assert.equal(result.code, code);
				// グループ中断では、パイプと変換の終了後も親の EXIT trap が一時ファイルを回収していることがある。
				await waitForProcessExit(converter, converterIdentity.started, deadline);
				await waitForProcessExit(parent, phaseIdentity.started, deadline);
				if (signal !== "SIGKILL") assert.deepEqual(readdirSync(temp), []);
				assert.deepEqual(readFileSync(input), bytes);
				assert.equal(readFileSync(path.join(home, "phase.stdout"), "utf8"), "");
				assert.doesNotMatch(readFileSync(path.join(home, "phase.stderr"), "utf8"), /stage=/);
				assert.doesNotMatch(readFileSync(log, "utf8"), /comment|notify|label|merge/);
				assert.equal(existsSync(path.join(home, "gh-state.json")), false);
			} finally {
				if (group) killOwnedGroup(group, owned);
				const cleanupDeadline = AbortSignal.timeout(5000);
				for (const [pid, started] of owned) await waitForProcessExit(pid, started, cleanupDeadline);
				await exited;
				rmSync(home, { recursive: true, force: true });
				assert.equal(existsSync(home), false);
			}
		}
	});
}
for (const mode of [
	"normal",
	"rewritten",
	"content-type",
	"filename",
	"no-attachment",
	"retry",
	"recover",
	"429",
	"guild-missing",
	"channel",
	"response-channel",
	"old",
	"invalid",
	"recovery",
] as const) {
	test(`#75 T2/T5/T6: RPCから動画承認とcleanupまで（${mode}）`, async (t) => {
		if (spawnSync("which", ["ffmpeg", "ffprobe"], { env: process.env }).status !== 0) {
			t.skip("ffmpeg または ffprobe がありません（動画の結合テストに両方が必要）");
			return;
		}
		const home = mkdtempSync(path.join(os.tmpdir(), "dle75-"));
		mkdirSync(path.join(home, "tmp"));
		const input = path.join(home, "input.mp4");
		const expectedVideo = readFileSync(video);
		// recover は最初の投稿だけ content-type が合わない。
		let recovered = false;
		const expectedSha = digest(expectedVideo);
		writeFileSync(input, expectedVideo);
		assert.equal(digest(readFileSync(input)), expectedSha);
		const probe = spawnSync(
			"ffprobe",
			["-v", "error", "-show_entries", "format=format_name:stream=codec_name,pix_fmt", "-of", "json", input],
			{ encoding: "utf8", timeout: 10000 },
		);
		assert.equal(probe.status, 0, probe.stderr);
		const info = JSON.parse(probe.stdout);
		assert.ok(info.format.format_name.split(",").includes("mp4"));
		assert.deepEqual(info.streams, [{ codec_name: "h264", pix_fmt: "yuv420p" }]);
		writeFileSync(
			path.join(home, "config.json"),
			JSON.stringify({
				channelIds: ["900", "456"],
				defaultChannelId: "456",
				allowedUserIds: ["111"],
				board: { enabled: false },
			}),
		);
		const config = loadConfig(home);
		config.socketPath = path.join(home, "engine.sock");
		const harness = path.join(home, "harness.json");
		writeFileSync(
			harness,
			JSON.stringify({
				project: "test",
				repo: "example/project",
				owners: ["111"],
				worktreeRoot: path.join(home, "worktrees"),
				hooks: {},
				notify: { envFiles: [] },
			}),
		);
		let gets = 0,
			sleeps = 0,
			sent = 0;
		const posts: { id: string; content: string; file?: string }[] = [];
		let pendingId: number | undefined;
		let reaction: (d: unknown, kind: "add" | "remove") => void = () => {};
		const rest = new Rest({
			token: "fixture-only",
			sleep: () => {
				sleeps++;
				return Promise.resolve();
			},
			fetchImpl: async (url, init) => {
				const route = String(url).replace("https://discord.com/api/v10", "");
				if (route === "/channels/456" && init?.method === "GET") {
					gets++;
					if (mode === "429" || (mode === "retry" && gets === 1))
						return new Response(JSON.stringify({ retry_after: 0 }), { status: 429 });
					if (mode === "retry") {
						assert.match(state().comments.at(-1).body, /harness:pending/);
						const pending = engine.ledger.attentionByMessageId(posts[0]?.id ?? "");
						assert.ok(pending);
						await answer(pending);
						const early = await call("harness-merge", ["3", "--chat-approval", "OK", "--attention", "A-1"]);
						assert.equal(early.code, 1, early.stderr);
						assert.doesNotMatch(readFileSync(env.MEDIA_LOG, "utf8"), /^merge /m);
					}
					return Response.json({
						id: mode === "channel" ? "900" : "456",
						guild_id: mode === "guild-missing" ? undefined : "123",
					});
				}
				if (route === "/channels/456/messages" && init?.method === "POST") {
					const form = init.body;
					let content: string,
						attachment: unknown[] = [],
						file: string | undefined;
					if (form instanceof FormData) {
						const pending = state().comments.at(-1);
						assert.match(pending.body, /harness:pending/);
						pendingId = pending.id;
						content = object(JSON.parse(String(form.get("payload_json")))).content as string;
						const blob = form.get("files[0]");
						assert.ok(blob instanceof File);
						const bytes = Buffer.from(await blob.arrayBuffer());
						assert.deepEqual(bytes, expectedVideo);
						file = path.join(home, "sent.mp4");
						writeFileSync(file, bytes);
						// Discord は MP4 のメタデータを書き換えるので、rewritten は同名・同型でサイズだけ変える。
						attachment = [
							{
								id: "111",
								filename: mode === "filename" ? "renamed.mp4" : blob.name,
								content_type:
									mode === "content-type" || (mode === "recover" && !recovered)
										? "application/octet-stream"
										: "video/mp4",
								size: mode === "rewritten" ? bytes.length + 1234 : bytes.length,
								url: "https://cdn.discordapp.com/attachments/456/111/demo.mp4?signature=secret",
							},
						];
						if (mode === "no-attachment") attachment = [];
					} else content = object(JSON.parse(String(form))).content as string;
					const id = String(++sent);
					if (content.startsWith("🟢 ")) posts.push({ id, content, file });
					return Response.json({
						id,
						channel_id: mode === "response-channel" ? "900" : "456",
						attachments: attachment,
					});
				}
				if (/^\/channels\/456\/messages\/[1-9][0-9]*\/reactions\//.test(route) && init?.method === "PUT")
					return new Response(null, { status: 204 });
				throw Error(`未知のfixture要求: ${route}`);
			},
		});
		// Ledger の作成・回答時刻の順序を、ホストの壁時計の補正から切り離す。
		let ledgerTime = Date.parse("2026-10-27T00:00:00Z");
		const engine = new Engine({
			config,
			rest,
			ledger: new Ledger(home, () => new Date(ledgerTime++)),
			log: () => {},
			gatewayFactory: (handlers) => {
				reaction = handlers.onReaction;
				return { start() {}, stop() {}, connected: true, user: { id: "999" } };
			},
		});
		// 旧engineと不正診断だけをRPC境界で注入し、他の状態は実Engineで作る。
		const original = engine.call.bind(engine);
		engine.call = async (who, method, args) => {
			const result = await original(who, method, args);
			if (method === "notify" && object(args).event === "merge-request") {
				const r = object(result);
				if (mode === "old") {
					delete r.discord;
					delete r.discord_error;
				}
				if (mode === "invalid") r.discord_error = { stage: "guild", reason: "https://secret\nBot secret\x1b" };
				if (mode === "recovery") {
					const state = path.join(home, ".harness/merge-recovery-3.json");
					rmSync(state);
					mkdirSync(state);
					writeFileSync(path.join(state, "keep"), "復旧書込不能");
					r.discord_error = { stage: "guild", reason: "fetch-failed" };
				}
			}
			return result;
		};
		const env = {
			...fixtureEnv,
			DLE_HOME: home,
			DLE_SOCKET: config.socketPath,
			DLE_PROJECT: "test",
			HARNESS_CONFIG: harness,
			CLAUDE_PROJECT_DIR: home,
			PATH: `${root}/tests/harness/fixtures:${process.env.PATH}`,
			PHASE_STUB: "1",
			MEDIA_LOG: path.join(home, "log"),
			POST_BODY: path.join(home, "body"),
			SENT_COPY: path.join(home, "sent.mp4"),
			TMPDIR: path.join(home, "tmp"),
			DISCORD_WEBHOOK_URL: "",
		};
		const call = (bin: string, args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
			new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
				const command = path.join(root, "bin", bin);
				const pipe = mode === "content-type" && bin === "harness-phase";
				execFile(
					pipe ? "bash" : command,
					pipe ? ["-o", "pipefail", "-c", '"$@" 2>phase.stderr | tee phase.stdout', "bash", command, ...args] : args,
					{ cwd: home, env: { ...env, ...extra }, timeout: 20000 },
					(error, stdout, stderr) =>
						resolve({
							code: error ? Number(error.code) : 0,
							stdout,
							stderr: pipe ? readFileSync(path.join(home, "phase.stderr"), "utf8") + stderr : stderr,
						}),
				);
			});
		const state = () => JSON.parse(readFileSync(path.join(home, "gh-state.json"), "utf8"));
		const waitForSavedAnswer = async ({ id, messageId, createdAt }: Attention) => {
			const deadline = performance.now() + 1000;
			for (;;) {
				// inbox の dle attention --all --json と同じ保存済みスナップショットを読む。
				const saved = (await readAttentionSnapshot(home)).items.find((entry) => entry.id === id);
				if (saved?.status === "resolved" || performance.now() >= deadline) {
					assert.equal(saved?.status, "resolved", `${id} の回答保存待ちが期限切れ`);
					assert.equal(saved.messageId, messageId);
					assert.equal(saved.createdAt, createdAt);
					assert.equal(saved.answer, "OK（Discord リアクション: owner）");
					assert.ok(validTime(saved.resolvedAt), `${id}: resolvedAt=${saved.resolvedAt}`);
					assert.ok(
						Date.parse(saved.resolvedAt) >= Date.parse(createdAt),
						`${id}: createdAt=${createdAt}, resolvedAt=${saved.resolvedAt}`,
					);
					return saved;
				}
				await delay(10);
			}
		};
		const answer = (attention: Attention) => {
			assert.ok(attention.messageId);
			assert.equal(attention.status, "open");
			reaction(
				{
					user_id: "111",
					channel_id: "456",
					message_id: attention.messageId,
					guild_id: "123",
					emoji: { id: null, name: DEFAULT_REACTION_EMOJI },
					member: { user: { id: "111", username: "owner" } },
				},
				"add",
			);
			return waitForSavedAnswer(attention);
		};
		try {
			await engine.start();
			const comment = path.join(home, "comment.md");
			writeFileSync(comment, `動画の確認\n${"あ".repeat(4000)}`);
			let oldAttention = "";
			if (mode === "recover") {
				const failed = await call(
					"harness-phase",
					[
						"3",
						"awaiting-merge",
						"--pr",
						"5",
						"--comment-file",
						comment,
						"--summary",
						"あ".repeat(3500),
						"--file",
						input,
					],
					{},
				);
				assert.equal(failed.code, 7, failed.stderr);
				assert.match(failed.stderr, /stage=attachment reason=content-type-mismatch/);
				assert.match(state().comments.at(-1).body, /harness:pending/);
				const old = engine.ledger.openAttention()[0];
				assert.ok(old?.messageId);
				oldAttention = old.id;
				await answer(old);
				recovered = true;
				posts.length = 0;
				gets = 0;
				sleeps = 0;
			}
			const result = await call("harness-phase", [
				"3",
				"awaiting-merge",
				"--pr",
				"5",
				"--comment-file",
				comment,
				"--summary",
				"あ".repeat(3500),
				"--file",
				input,
			]);
			assert.deepEqual(readdirSync(path.join(home, "tmp")), []);
			assert.equal(gets, mode === "429" || mode === "retry" ? 2 : 1);
			assert.equal(sleeps, mode === "429" || mode === "retry" ? 1 : 0);
			const att = engine.ledger.attention().at(-1);
			assert.ok(att);
			assert.equal(att.messageId, posts[0]?.id);
			assert.ok(posts.length > 1);
			assert.ok(posts.at(-1)?.file);
			assert.ok(posts.slice(0, -1).every((p) => !p.file));
			const success = mode === "normal" || mode === "rewritten" || mode === "retry" || mode === "recover";
			assert.equal(result.code, success ? 0 : 7, result.stderr);
			const recovery = path.join(home, ".harness/merge-recovery-3.json");
			const workRecovery = path.join(home, "worktrees/issue-3/.harness/merge-recovery-3.json");
			assert.ok(pendingId);
			assert.equal(state().comments.at(-1).id, pendingId);
			if (!success) {
				const expected = {
					"429": "guild reason=fetch-failed",
					"guild-missing": "guild reason=unavailable",
					channel: "channel reason=metadata-mismatch",
					"response-channel": "channel reason=mismatch",
					old: "message reason=missing",
					invalid: "input reason=invalid",
					recovery: "guild reason=fetch-failed",
					"content-type": "attachment reason=content-type-mismatch",
					filename: "attachment reason=filename-mismatch",
					"no-attachment": "attachment reason=missing",
				}[mode];
				assert.ok(result.stderr.includes(`stage=${expected}`), result.stderr);
				assert.equal(result.stderr.split("\n").filter((s) => s.includes("stage=")).length, 1);
				assert.doesNotMatch(result.stderr, /https:|Bot secret|signature=| at /);
				assert.equal(result.stderr.includes("\x1b"), false);
				if (mode === "recovery") assert.match(result.stderr, /復旧状態は未確認/);
				assert.ok(existsSync(recovery));
				assert.ok(existsSync(workRecovery));
				assert.match(state().comments.at(-1).body, /harness:pending/);
				assert.doesNotMatch(state().comments.at(-1).body, /harness:gate/);
				if (mode === "content-type") {
					assert.equal(result.stdout, "");
					assert.equal(readFileSync(path.join(home, "phase.stdout"), "utf8"), "");
					assert.ok(
						result.stderr.includes(
							"expectedFilename=demo-3-h264.mp4 actualFilename=demo-3-h264.mp4 expectedContentType=video/mp4 actualContentType=application/octet-stream attachmentCount=1",
						),
						result.stderr,
					);
					assert.match(result.stderr, /承認依頼は未完了/);
				}
			} else {
				assert.equal(existsSync(recovery), false);
				assert.equal(existsSync(workRecovery), false);
				const body = state().comments.at(-1).body;
				assert.match(body, new RegExp(`sha=${head} attention=${att.id}`));
				assert.match(body, new RegExp(`/123/456/${posts.at(-1)?.id}`));
				assert.ok(body.includes("demo-3-h264.mp4 / 添付確認済み（ファイル名・content-type: video/mp4）"), body);
				assert.doesNotMatch(body, /SHA-256|bytes|signature=|cdn\.discordapp\.com/);
				assert.doesNotMatch(body, /harness:pending/);
			}
			assert.deepEqual(state().labels, ["harness:awaiting-merge"]);
			// 許可された人のリアクションを実Engineに渡し、保存回答をinboxとmergeに読ませる。
			if (success && mode !== "retry") {
				const ids = [att.id];
				if (oldAttention) {
					assert.notEqual(att.id, oldAttention);
					ids.unshift(oldAttention);
				}
				for (const id of ids) {
					const rejected = await call("harness-merge", ["3", "--chat-approval", "OK", "--attention", id]);
					assert.equal(rejected.code, 1, rejected.stderr);
				}
				assert.doesNotMatch(readFileSync(env.MEDIA_LOG, "utf8"), /^merge /m);
			}
			const saved = await (mode === "retry" ? waitForSavedAnswer(att) : answer(att));
			const inbox = await call("harness-inbox");
			assert.equal(inbox.code, 0, inbox.stderr);
			const event = JSON.parse(inbox.stdout);
			if (success) {
				assert.equal(event.kind, "chat-merge-ok", inbox.stdout);
				assert.equal(event.attention, att.id);
				assert.equal(event.body, saved.answer);
				assert.equal(event.resolvedAt, saved.resolvedAt);
			}
			const merge = await call(
				"harness-merge",
				["3", "--chat-approval", "OK", "--attention", att.id],
				success ? { CI_BAD: "1" } : {},
			);
			assert.equal(merge.code, 1, merge.stderr);
			assert.doesNotMatch(readFileSync(env.MEDIA_LOG, "utf8"), /^merge /m);
			if (success) {
				const merged = await call("harness-merge", [
					"3",
					"--chat-approval",
					event.body,
					"--attention",
					event.attention,
				]);
				assert.equal(merged.code, 0, merged.stderr);
				const lines = readFileSync(env.MEDIA_LOG, "utf8")
					.split("\n")
					.filter((s) => s.startsWith("merge "));
				assert.equal(lines.length, 1);
				assert.ok(lines[0]?.includes(`--match-head-commit ${head}`));
			}
		} finally {
			await engine.stop();
			rmSync(home, { recursive: true, force: true });
		}
	});
}
