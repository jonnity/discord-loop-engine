import "./isolate.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Ledger } from "../src/ledger.ts";

const cli = path.resolve(import.meta.dirname, "../bin/dle");
const fakeDiscord = `
globalThis.fetch = (url) => {
	if (!/^https:\\/\\/discord\\.com\\/api\\/v10\\//.test(String(url))) throw Error("fixture: external request");
	return Promise.resolve(Response.json({ id: "fixture" }));
};
globalThis.WebSocket = class {
	addEventListener(type, fn) {
		if (type === "message") queueMicrotask(() => {
			fn({data: JSON.stringify({op:10,d:{heartbeat_interval:60000}})});
			fn({data: JSON.stringify({op:0,t:"READY",d:{user:{id:"fixture"},session_id:"fixture",resume_gateway_url:"wss://gateway.discord.gg"}})});
		});
	}
	send() {}
	close() {}
};
`;
const fakeGh = `
import { writeFileSync,readFileSync } from "node:fs";
if(process.argv.some((arg)=>arg.includes("query TaskReconcile"))){
 const fields=readFileSync("/proc/self/stat","utf8").split(") ").at(-1).split(" ");
 const dir=process.env.TRIAL;
 writeFileSync(dir+"/started.json",JSON.stringify({pid:process.pid,group:Number(fields[2]),start:fields[19]}));
 if(process.env.ENDING==="success"){
  console.log(JSON.stringify({data:{repository:{nameWithOwner:"example/repo",i0:{number:9,state:"OPEN",title:"取得済み"}}}}));
 }else{
 process.on("SIGTERM",()=>{});
 setInterval(()=>{},1000);
 }
}else console.log("{}");
`;

function stat(pid: number) {
	try {
		const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ") ?? [];
		if (fields[0] !== "Z" && fields[0] !== "X") return { group: Number(fields[2]), start: fields[19] };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH")
			throw error;
	}
}

function groupMembers(group: number) {
	return readdirSync("/proc")
		.filter((entry) => /^\d+$/.test(entry))
		.map(Number)
		.filter((pid) => stat(pid)?.group === group);
}

// 起動・遷移の最中は /proc/<pid>/environ が一時的に読めない（EACCES/ESRCH/ENOENT）。
// 読めない間は「所有を確認できない」として待ち、読めて TRIAL が無ければ即座に失敗する。
// 所有していないプロセスを自分のものと見なさないため、期限内に確認できなければ失敗にする。
async function confirmOwned(pids: () => number[], dir: string, timeout = 5_000) {
	const end = performance.now() + timeout;
	let pending = "";
	do {
		const unknown: string[] = [];
		for (const pid of pids()) {
			try {
				if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`TRIAL=${dir}`))
					throw new Error(`pid ${pid} はこの試験の所有ではない`);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EACCES" && code !== "ESRCH" && code !== "ENOENT") throw error;
				unknown.push(`pid ${pid} (${code})`);
			}
		}
		if (!unknown.length) return;
		pending = unknown.join(", ");
		await delay(25);
	} while (performance.now() < end);
	throw new Error(`所有を確認できない（${timeout}ms 待機）: ${pending}`);
}

async function until<T>(fn: () => T | undefined | false, timeout: number): Promise<T> {
	const end = performance.now() + timeout;
	while (performance.now() < end) {
		const result = fn();
		if (result !== undefined && result !== false) return result;
		await delay(25);
	}
	throw new Error(`fixture の待機期限 ${timeout}ms`);
}

type Ending =
	| "success"
	| "SIGHUP"
	| "SIGTERM"
	| "SIGINT"
	| "group"
	| "wrapper-parent"
	| "pipe-reader"
	| "engine-sigkill"
	| "timeout";

async function trial(ending: Ending, runner: "direct" | "bash" | "pnpm") {
	const dir = mkdtempSync("/tmp/dle-120.");
	const bin = path.join(dir, "bin");
	const repo = path.join(dir, "repo");
	const socket = path.join(dir, "engine.sock");
	const log = path.join(dir, "engine.log");
	const recorded = path.join(dir, "started.json");
	const pidFile = path.join(dir, "engine.pid");
	assert.deepEqual(readdirSync(dir), []);
	mkdirSync(bin);
	mkdirSync(path.join(repo, ".claude"), { recursive: true });
	writeFileSync(path.join(repo, ".claude", "harness.json"), "{}");
	writeFileSync(
		path.join(dir, "config.json"),
		JSON.stringify({
			channelIds: ["1"],
			allowedUserIds: ["2"],
			tmuxSession: "fixture-120",
			claudeBin: "claude",
			worker: { refresh: { enabled: false } },
		}),
	);
	writeFileSync(
		path.join(dir, "projects.json"),
		JSON.stringify([{ name: "fixture", repo: "example/repo", path: repo, mode: "harness", active: true }]),
	);
	writeFileSync(path.join(dir, "discord.mjs"), fakeDiscord);
	writeFileSync(path.join(dir, "gh.mjs"), fakeGh);
	writeFileSync(path.join(bin, "gh"), '#!/bin/bash\nexec node "$TRIAL/gh.mjs" "$@"\n', { mode: 0o700 });
	writeFileSync(path.join(bin, "claude"), '#!/bin/bash\necho "claude" >> "$TRIAL/starts"\nexit 1\n', {
		mode: 0o700,
	});
	writeFileSync(
		path.join(bin, "tmux"),
		'#!/bin/bash\n[[ "$1" == send-keys ]] && printf "%s\\n" "$*" >> "$TRIAL/sends"\nexit 1\n',
		{ mode: 0o700 },
	);

	const ledger = new Ledger(dir);
	const task = ledger.createTask({ project: "fixture", issue: "9", title: "" });
	writeFileSync(path.join(bin, "systemctl"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
	const env = {
		...process.env,
		TMPDIR: dir,
		ENDING: ending,
		TRIAL: dir,
		DLE_HOME: dir,
		DLE_SOCKET: socket,
		DISCORD_BOT_TOKEN: "fixture",
		PATH: `${bin}:${process.env.PATH}`,
		NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(path.join(dir, "discord.mjs"))}`,
	};
	const fd = openSync(log, "w", 0o600);
	const pipe =
		runner === "pnpm"
			? 'pnpm exec ./bin/dle start 2>&1 | tee "$TRIAL/engine.log"'
			: '"$1" start 2>&1 | tee "$TRIAL/engine.log"';
	const child =
		runner === "direct"
			? spawn(cli, ["start"], { env, detached: true, stdio: ["ignore", fd, fd] })
			: spawn("bash", ["-o", "pipefail", "-c", pipe, "fixture", cli], {
					cwd: path.dirname(path.dirname(cli)),
					env,
					detached: true,
					stdio: "ignore",
				});
	closeSync(fd);
	const group = child.pid;
	const closed = once(child, "exit");
	assert.ok(group);
	const groups = new Set([group]);
	const members = () => [...groups].flatMap(groupMembers);
	try {
		const started = await until(() => {
			if (existsSync(recorded)) {
				const raw = readFileSync(recorded, "utf8");
				if (raw.endsWith("}")) return JSON.parse(raw) as { pid: number; group: number; start: string };
			}
			if (child.exitCode !== null) throw Error(readFileSync(log, "utf8"));
		}, 45_000);
		const engine = Number(readFileSync(pidFile, "utf8"));
		assert.ok(existsSync(socket));
		// pnpm の版によっては engine が別のプロセスグループを作る。
		const engineGroup = stat(engine)?.group;
		assert.ok(engineGroup);
		await confirmOwned(() => [engine], dir);
		assert.ok(engineGroup === group || runner === "pnpm");
		groups.add(engineGroup);
		await confirmOwned(members, dir);
		if (ending !== "success") assert.deepEqual(stat(started.pid), { group: engineGroup, start: started.start });
		assert.equal(started.group, engineGroup);
		assert.ok(started.start);
		if (ending === "success") {
			await until(() => ledger.task(task.id)?.title === "取得済み", 5000);
			process.kill(engine, "SIGTERM");
		} else if (ending === "timeout") {
			await until(() => !stat(started.pid), 12_000);
			await until(() => readFileSync(log, "utf8").includes("task-reconcile"), 5_000);
			process.kill(engine, "SIGTERM");
		} else if (ending === "group") {
			process.kill(-engineGroup, "SIGINT");
		} else if (ending === "wrapper-parent") {
			assert.notEqual(group, engine);
			process.kill(group, "SIGKILL");
			assert.deepEqual(await closed, [null, "SIGKILL"]);
			assert.equal(stat(engine)?.group, engineGroup);
			process.kill(engine, "SIGTERM");
		} else if (ending === "engine-sigkill") {
			process.kill(engine, "SIGKILL");
			await until(() => !stat(engine), 5_000);
			assert.deepEqual(stat(started.pid), { group: engineGroup, start: started.start });
			assert.ok(existsSync(socket));
			process.kill(started.pid, "SIGKILL");
			await until(() => !members().length, 5_000);
			rmSync(socket);
			rmSync(pidFile);
		} else if (ending === "pipe-reader") {
			const reader = await until(
				() =>
					groupMembers(group).find((pid) => {
						try {
							return readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "tee";
						} catch {
							return false;
						}
					}),
				5_000,
			);
			process.kill(reader, "SIGKILL");
			assert.equal(stat(engine)?.group, engineGroup);
			await until(() => !stat(started.pid), 12_000);
		} else {
			process.kill(engine, ending);
		}
		await until(() => !members().length && !existsSync(socket), 5_000);
		assert.equal(stat(started.pid), undefined);
		assert.ok(!existsSync(pidFile));
		assert.ok(!existsSync(path.join(dir, "sends")));
		assert.ok(!existsSync(path.join(dir, "starts")));
		assert.equal(ledger.task(task.id)?.title, ending === "success" ? "取得済み" : "");
		const messages = ledger.drain("concierge").filter((i) => i.meta.kind === "task-reconcile");
		assert.equal(messages.length, Number(ending === "success"));
		assert.ok(!readdirSync(dir).some((n) => n.includes(".tmp-")));
		const [code, signal] = await closed;
		if (runner === "direct")
			assert.deepEqual([code, signal], ending === "engine-sigkill" ? [null, "SIGKILL"] : [0, null]);
		else if (ending === "pipe-reader" || ending === "engine-sigkill") assert.ok(code !== 0 || signal);
		else if (!["wrapper-parent", "group"].includes(ending)) assert.equal(code, 0);
	} finally {
		for (const pid of members()) {
			const identity = stat(pid);
			if (!identity) continue;
			await confirmOwned(() => (stat(pid) ? [pid] : []), dir);
			if (stat(pid)?.start === identity.start && stat(pid)?.group === identity.group) process.kill(pid, "SIGKILL");
		}
		await until(() => !members().length, 5_000);
		rmSync(dir, { recursive: true, force: true });
		assert.ok(!existsSync(dir));
	}
}

test(
	"T8 実 CLI の読み取り子を独立環境で回収する",
	{ concurrency: 9, skip: process.platform !== "linux" },
	async (t) => {
		await Promise.all(
			(
				[
					"success",
					"SIGHUP",
					"SIGTERM",
					"SIGINT",
					"group",
					"wrapper-parent",
					"pipe-reader",
					"engine-sigkill",
					"timeout",
				] as const
			).map((ending) =>
				t.test(`T8 実 CLI の子回収 ${ending} を独立環境で3回`, async () => {
					let runner: "direct" | "bash" | "pnpm" =
						ending === "wrapper-parent" || ending === "pipe-reader" ? "bash" : "direct";
					if (process.env.RECONCILE_TEST_PNPM === "1") runner = "pnpm";
					for (let i = 0; i < 3; i++) await trial(ending, runner);
				}),
			),
		);
	},
);
