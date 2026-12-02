import "./isolate.ts";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import type { Run } from "../src/projects.ts";
import { Rest } from "../src/rest.ts";
import { Supervisor } from "../src/supervisor.ts";

const start = Date.parse("2026-12-03T00:00:00Z");

// 偽 tmux・偽 git・偽 gh だけで、engine から supervisor の送信・journal・状態ファイルまでを通す
function fixture(opts: { wake?: boolean; pane?: string } = {}) {
	const home = realpathSync(mkdtempSync(path.join(process.env.DLE_HOME ?? "/tmp", "codex-engine-")));
	const worktrees = `${home}-worktrees`;
	const wt = path.join(worktrees, "repo", "issue-3");
	mkdirSync(path.join(wt, ".harness"), { recursive: true });
	writeFileSync(path.join(wt, ".harness", "codex-spec-3.id"), "@5\n");
	writeFileSync(path.join(wt, ".harness", "codex-spec-3.exit"), "EXIT=0\n");
	writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({
			channelIds: ["1"],
			allowedUserIds: ["2"],
			...(opts.wake === false ? { worker: { wake: { enabled: false } } } : {}),
		}),
	);
	mkdirSync(path.join(home, ".claude"));
	writeFileSync(path.join(home, ".claude", "harness.json"), "{}");
	const calls: string[] = [];
	const keys: string[] = [];
	let now = 0;
	let pane = opts.pane ?? "会話の履歴\n❯ ";
	let engine: Engine;
	const exec: Run = async (cmd, args) => {
		calls.push(cmd);
		if (cmd === "git" && args.includes("worktree"))
			return { ok: true, stdout: `worktree ${home}\0\0worktree ${wt}\0HEAD x\0\0`, stderr: "" };
		if (cmd === "tmux") return { ok: true, stdout: `dle\t@5\tcodex-spec-3\t%9\t1\t${wt}\n`, stderr: "" };
		return { ok: false, stdout: "", stderr: "" };
	};
	const supervisor = new Supervisor({
		tmuxSession: "dle",
		isLive: (name) => name === "repo",
		targets: () => engine.targets(),
		tmux: async (args) => {
			if (args[0] === "list-windows") return { ok: true, stdout: "dle-repo" };
			if (args[0] === "display-message") return { ok: true, stdout: "1" };
			if (args[0] === "capture-pane") return { ok: true, stdout: pane };
			if (args[0] === "send-keys") keys.push(args.slice(3).join(" "));
			return { ok: true, stdout: "" };
		},
		now: () => start + now,
		wait: () => Promise.resolve(),
		readSession: () => Promise.resolve({ sessionId: "f", cwd: home, status: "idle", updatedAt: 0 }),
		readTranscript: () => Promise.resolve({ tokens: 10, mtimeMs: 0, subagentMtimeMs: 0 }),
		notify: () => {},
		promptDelayMs: 0,
	});
	const delivered: string[] = [];
	engine = new Engine({
		config: loadConfig(home),
		supervisor,
		exec,
		wakeNow: () => now,
		wakeWall: () => start + now,
		log: () => {},
		rest: new Rest({ token: "fixture" }),
		gatewayFactory: () => ({ start() {}, stop() {}, connected: false, user: null }),
	});
	const deliver = engine.deliver.bind(engine);
	engine.deliver = (name, content, meta) => {
		delivered.push(content);
		return deliver(name, content, meta);
	};
	engine.ledger.upsertProject({ name: "repo", repo: "example/repo", mode: "harness", active: true, path: home });
	return {
		engine,
		home,
		calls,
		keys,
		delivered,
		setPane: (p: string) => {
			pane = p;
		},
		advance: (ms: number) => {
			now += ms;
		},
		journal: () => {
			const dir = path.join(home, "journal");
			return existsSync(dir)
				? readdirSync(dir)
						.map((f) => readFileSync(path.join(dir, f), "utf8"))
						.join("")
				: "";
		},
		clean: () => {
			rmSync(worktrees, { recursive: true, force: true });
		},
	};
}

test("engine: Codex の終了を巡回で見つけ、固定コマンドを送り、journal と状態ファイルに実行キー付きで残す", async () => {
	const f = fixture();
	try {
		await f.engine.codexWakeTick();
		assert.deepEqual(f.keys, ["-l /discord-loop-engine:issue-loop", "Enter"]);
		assert.match(f.journal(), /\[repo\] #3 codex spec run=[0-9a-f]{12} attempt=\S+ sent send=\S+-s1/);
		const state = JSON.parse(readFileSync(path.join(f.home, "codex-wake", "state.json"), "utf8"));
		assert.equal(state.version, 1);
		assert.equal(state.episodes.repo.sends, 1);
	} finally {
		f.clean();
	}
});

test("engine: 入力欄に人の入力があれば send-keys は 0 回で、15 分後に窓口へ info が 1 回だけ届き、入力が片付くと進む", async () => {
	const f = fixture({ pane: "会話の履歴\n❯ 書きかけの文" });
	try {
		await f.engine.codexWakeTick();
		assert.deepEqual(f.keys, []);
		assert.match(f.journal(), /deferred input/);
		for (let i = 0; i < 40; i++) {
			f.advance(30_000);
			await f.engine.codexWakeTick();
		}
		const infos = f.delivered.filter((d) => d.includes("worker を起こせていません"));
		assert.equal(infos.length, 1);
		assert.deepEqual(f.keys, []);
		f.setPane("会話の履歴\n❯ ");
		f.advance(2 * 60_000);
		await f.engine.codexWakeTick();
		assert.equal(f.keys.length, 2);
	} finally {
		f.clean();
	}
});

test("engine: wake が OFF なら tmux・git の読取りも起床要求も journal・状態ファイルの書込みも起きない", async () => {
	const f = fixture({ wake: false });
	try {
		await f.engine.codexWakeTick();
		assert.deepEqual(f.calls, []);
		assert.deepEqual(f.keys, []);
		assert.equal(f.journal(), "");
		assert.equal(existsSync(path.join(f.home, "codex-wake")), false);
	} finally {
		f.clean();
	}
});
