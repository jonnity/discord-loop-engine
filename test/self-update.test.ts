// self-update が保証すること:
// - 実運用 checkout を fast-forward し、dle.service だけを systemctl restart で再起動する（tmux・dle up は使わない）
// - 未コミットの変更・別ブランチ・分岐・fetch 失敗のときは checkout を動かさず、再起動もせず、知らせる
// - 依存（package-lock.json）が変わったら npm ci してから再起動し、失敗したら元に戻して再起動しない
// - 再起動後に新しい MainPID が welcome を返さなければ元に戻して再起動し直す
// - trigger は対象外のとき何も出さず 0 で終わる
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readSelfUpdateLenient } from "../src/config.ts";
import { probe } from "../src/engine-probe.ts";
import { socketPath } from "../src/protocol.ts";
import {
	type Deps,
	decideTrigger,
	normalizeRepo,
	parseRunArgv,
	type RunArgs,
	realExec,
	runArgv,
	runLocked,
	runUpdate,
} from "../src/self-update.ts";

process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "t";
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "t@example.com";

const root = path.resolve(import.meta.dirname, "..");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

function commit(dir: string, file: string, content: string, msg = file) {
	mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	writeFileSync(path.join(dir, file), content);
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", msg);
}

interface World {
	tmp: string;
	checkout: string;
	seed: string;
	old: string;
	args: RunArgs;
	calls: string[];
	notices: { body: string; url: string }[];
	sleeps: number[];
	sys: { pid: number; restarts: number; badSha: string | null; noEffect: boolean; npmFails: boolean };
	up: { value: boolean };
	deps: Deps;
	servers: Server[];
	push: (file: string, content: string) => string;
	listen: (sock: string) => Promise<void>;
	done: () => void;
}

async function world(): Promise<World> {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "dle-su-"));
	const origin = path.join(tmp, "origin.git");
	const seed = path.join(tmp, "seed");
	const checkout = path.join(tmp, "checkout");
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
	execFileSync("git", ["init", "-q", "-b", "main", seed]);
	git(seed, "remote", "add", "origin", origin);
	commit(seed, "package.json", "{}");
	commit(seed, ".claude-plugin/plugin.json", JSON.stringify({ version: "0.1.0" }));
	git(seed, "push", "-q", "origin", "main");
	execFileSync("git", ["clone", "-q", origin, checkout]);
	const old = git(checkout, "rev-parse", "HEAD");
	const calls: string[] = [];
	const notices: { body: string; url: string }[] = [];
	const sleeps: number[] = [];
	const sys = { pid: 100, restarts: 0, badSha: null as string | null, noEffect: false, npmFails: false };
	const up = { value: true };
	const servers: Server[] = [];
	const args: RunArgs = {
		checkout,
		service: "dle.service",
		branch: "main",
		socketPath: path.join(tmp, "e.sock"),
		repo: "example/project",
	};
	const deps: Deps = {
		exec: async (cmd, a, opts) => {
			calls.push([cmd, ...a].join(" "));
			if (cmd === "git") return realExec(cmd, a, opts);
			if (cmd === "systemctl" && a[1] === "show")
				return { code: 0, stdout: `ActiveState=active\nMainPID=${sys.pid}\n`, stderr: "" };
			if (cmd === "systemctl" && a[1] === "restart") {
				sys.restarts++;
				if (!sys.noEffect) sys.pid++;
				up.value = git(checkout, "rev-parse", "HEAD") !== sys.badSha;
				return { code: 0, stdout: "", stderr: "" };
			}
			if (cmd === "npm") return { code: sys.npmFails ? 1 : 0, stdout: "", stderr: "" };
			throw new Error(`unexpected command: ${cmd}`);
		},
		probe: async (s) => (await probe(s, tmp, AbortSignal.timeout(2000))) === "ok",
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		notify: async (body, url) => {
			notices.push({ body, url });
		},
		log: () => {},
	};
	const listen = (sock: string) =>
		new Promise<void>((resolve) => {
			const server = createServer((c) => {
				c.on("data", () => {
					if (up.value) c.write(`${JSON.stringify({ type: "welcome", role: "cli", permissionRelay: false })}\n`);
					else c.destroy();
				});
			});
			servers.push(server);
			server.listen(sock, resolve);
		});
	await listen(args.socketPath);
	return {
		tmp,
		checkout,
		seed,
		old,
		args,
		calls,
		notices,
		sleeps,
		sys,
		up,
		deps,
		servers,
		push: (file, content) => {
			commit(seed, file, content);
			git(seed, "push", "-q", "origin", "main");
			return git(seed, "rev-parse", "HEAD");
		},
		listen,
		done: () => {
			for (const s of servers) s.close();
			rmSync(tmp, { recursive: true, force: true });
		},
	};
}
const restarts = (w: World) => w.calls.filter((c) => c.startsWith("systemctl --user restart"));
const head = (w: World) => git(w.checkout, "rev-parse", "HEAD");

test("正常: checkout が進み、dle.service を1回だけ再起動し、from→to と件数を知らせる", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		const next = w.push("b.txt", "2");
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "updated");
		assert.equal(head(w), next);
		assert.deepEqual(restarts(w), ["systemctl --user restart dle.service"]);
		assert.equal(w.notices.length, 1);
		assert.match(w.notices[0]?.body ?? "", new RegExp(`${w.old.slice(0, 7)}.*${next.slice(0, 7)}.*2 コミット`));
		assert.match(w.notices[0]?.url ?? "", /compare/);
		assert.ok(!w.calls.some((c) => /tmux|dle (up|start|restart)|npm/.test(c)));
	} finally {
		w.done();
	}
});

test("既に最新: 何も再起動せず、通知しない", async () => {
	const w = await world();
	try {
		assert.deepEqual(await runUpdate(w.args, w.deps), { kind: "up-to-date" });
		assert.equal(restarts(w).length, 0);
		assert.equal(w.notices.length, 0);
	} finally {
		w.done();
	}
});

for (const how of ["modified", "staged"]) {
	test(`追跡ファイルの変更（${how}）があれば反映せず知らせる`, async () => {
		const w = await world();
		try {
			w.push("a.txt", "1");
			writeFileSync(path.join(w.checkout, "package.json"), '{"x":1}');
			if (how === "staged") git(w.checkout, "add", "package.json");
			const r = await runUpdate(w.args, w.deps);
			assert.deepEqual(r, { kind: "refused", reason: "dirty" });
			assert.equal(head(w), w.old);
			assert.equal(restarts(w).length, 0);
			assert.equal(w.notices.length, 1);
		} finally {
			w.done();
		}
	});
}

test("未追跡ファイルだけなら反映する", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		writeFileSync(path.join(w.checkout, "stray.log"), "x");
		assert.equal((await runUpdate(w.args, w.deps)).kind, "updated");
	} finally {
		w.done();
	}
});

test("別ブランチ・detached は反映しない", async () => {
	for (const mode of ["other", "detached"]) {
		const w = await world();
		try {
			w.push("a.txt", "1");
			git(w.checkout, "checkout", "-q", ...(mode === "other" ? ["-b", "topic"] : ["--detach"]));
			assert.deepEqual(await runUpdate(w.args, w.deps), { kind: "refused", reason: "branch" });
			assert.equal(restarts(w).length, 0);
			assert.equal(w.notices.length, 1);
		} finally {
			w.done();
		}
	}
});

test("checkout にローカルコミットがあり分岐していれば反映しない", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		commit(w.checkout, "local.txt", "x");
		const local = head(w);
		assert.deepEqual(await runUpdate(w.args, w.deps), { kind: "refused", reason: "diverged" });
		assert.equal(head(w), local);
		assert.equal(restarts(w).length, 0);
		assert.equal(w.notices.length, 1);
	} finally {
		w.done();
	}
});

test("fetch に失敗したら反映しない", async () => {
	const w = await world();
	try {
		git(w.checkout, "remote", "set-url", "origin", path.join(w.tmp, "missing.git"));
		assert.deepEqual(await runUpdate(w.args, w.deps), { kind: "refused", reason: "fetch-failed" });
		assert.equal(restarts(w).length, 0);
		assert.equal(w.notices.length, 1);
	} finally {
		w.done();
	}
});

test("package-lock.json が変わったら npm ci してから再起動する", async () => {
	const w = await world();
	try {
		w.push("package-lock.json", "{}");
		assert.equal((await runUpdate(w.args, w.deps)).kind, "updated");
		const npm = w.calls.findIndex((c) => c.startsWith("npm ci"));
		const restart = w.calls.findIndex((c) => c.startsWith("systemctl --user restart"));
		assert.ok(npm >= 0 && npm < restart);
	} finally {
		w.done();
	}
});

test("依存の導入に失敗したら元に戻し、再起動せず知らせる", async () => {
	const w = await world();
	try {
		w.push("package-lock.json", "{}");
		w.sys.npmFails = true;
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "deps-failed");
		assert.equal(head(w), w.old);
		assert.equal(restarts(w).length, 0);
		assert.match(w.notices[0]?.body ?? "", /依存の導入に失敗/);
	} finally {
		w.done();
	}
});

test("再起動後に応答がなければ元に戻して再起動し直す", async () => {
	const w = await world();
	try {
		w.sys.badSha = w.push("a.txt", "1");
		const r = await runUpdate(w.args, w.deps);
		assert.deepEqual(r, { kind: "rolled-back", from: w.old, to: w.sys.badSha, recovered: true });
		assert.equal(head(w), w.old);
		assert.equal(restarts(w).length, 2);
		assert.match(w.notices[0]?.body ?? "", /戻しました/);
		assert.doesNotMatch(w.notices[0]?.body ?? "", /戻した後も/);
	} finally {
		w.done();
	}
});

test("戻しても応答しなければ recovered=false で知らせる", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		w.up.value = false;
		w.sys.badSha = "*";
		// 常に応答しない engine
		for (const s of w.servers) s.close();
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "rolled-back");
		assert.equal(r.kind === "rolled-back" && r.recovered, false);
		assert.match(w.notices[0]?.body ?? "", /戻した後も応答がありません/);
	} finally {
		w.done();
	}
});

test("巻き戻しの reset が拒否されたら、戻したと言わず再起動もしない", async () => {
	const w = await world();
	try {
		w.sys.badSha = w.push("a.txt", "1");
		const inner = w.deps.exec;
		// 反映後に人が tracked ファイルを編集した状況。reset --keep は old に戻すとき a.txt を消せず拒否する
		w.deps.exec = async (cmd, a, opts) => {
			if (cmd === "systemctl" && a[1] === "restart") writeFileSync(path.join(w.checkout, "a.txt"), "edited");
			return inner(cmd, a, opts);
		};
		const r = await runUpdate(w.args, w.deps);
		assert.deepEqual(r, { kind: "rolled-back", from: w.old, to: w.sys.badSha, recovered: false });
		assert.equal(head(w), w.sys.badSha);
		assert.equal(restarts(w).length, 1);
		assert.match(w.notices[0]?.body ?? "", /巻き戻せませんでした/);
		assert.doesNotMatch(w.notices[0]?.body ?? "", /に戻しました/);
	} finally {
		w.done();
	}
});

test("依存導入の失敗後に reset が拒否されたら、戻せなかったと知らせる", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		const next = w.push("package-lock.json", "{}");
		w.sys.npmFails = true;
		const inner = w.deps.exec;
		w.deps.exec = async (cmd, a, opts) => {
			if (cmd === "npm") writeFileSync(path.join(w.checkout, "a.txt"), "edited");
			return inner(cmd, a, opts);
		};
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "deps-failed");
		assert.equal(head(w), next);
		assert.equal(restarts(w).length, 0);
		assert.match(w.notices[0]?.body ?? "", /戻せませんでした/);
		assert.doesNotMatch(w.notices[0]?.body ?? "", /のまま。再起動していません）。$/);
	} finally {
		w.done();
	}
});

test("MainPID が変わらなければ（restart が効いていない）失敗扱い", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		w.sys.noEffect = true;
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "rolled-back");
	} finally {
		w.done();
	}
});

test("10 秒後の再確認で MainPID が変わっていたら失敗扱い", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		const sleep = w.deps.sleep;
		let first = true;
		w.deps.sleep = async (ms) => {
			if (ms === 10_000 && first) {
				first = false;
				w.sys.pid++;
			}
			return sleep(ms);
		};
		const r = await runUpdate(w.args, w.deps);
		assert.equal(r.kind, "rolled-back");
		assert.equal(r.kind === "rolled-back" && r.recovered, true);
	} finally {
		w.done();
	}
});

test("plugin の version が上がったら plugin の更新と dle restart が必要と知らせる", async () => {
	const w = await world();
	try {
		w.push(".claude-plugin/plugin.json", JSON.stringify({ version: "0.2.0" }));
		const r = await runUpdate(w.args, w.deps);
		assert.deepEqual(r.kind === "updated" && r.plugin, { from: "0.1.0", to: "0.2.0" });
		assert.match(w.notices[0]?.body ?? "", /plugin の更新と `dle restart` が必要/);
	} finally {
		w.done();
	}
});

test("lock 中の2回目は pending を作って終わり、1回目が終わりに再実行する", async () => {
	const w = await world();
	try {
		const home = path.join(w.tmp, "home");
		mkdirSync(home);
		writeFileSync(path.join(home, "self-update.lock"), String(process.pid));
		assert.deepEqual(await runLocked(w.args, w.deps, home), []);
		assert.ok(existsSync(path.join(home, "self-update.pending")));
		assert.equal(w.calls.length, 0);
		rmSync(path.join(home, "self-update.pending"));
		rmSync(path.join(home, "self-update.lock"));

		w.push("a.txt", "1");
		const exec = w.deps.exec;
		let injected = false;
		w.deps.exec = async (cmd, a, o) => {
			const result = await exec(cmd, a, o);
			// fetch の後に入ったコミットは、pending による再実行で拾う
			if (!injected && a.includes("fetch")) {
				injected = true;
				writeFileSync(path.join(home, "self-update.pending"), "");
				w.push("b.txt", "2");
			}
			return result;
		};
		const results = await runLocked(w.args, w.deps, home);
		assert.deepEqual(
			results.map((x) => x.kind),
			["updated", "updated"],
		);
		assert.equal(head(w), git(w.seed, "rev-parse", "HEAD"));
		assert.ok(!existsSync(path.join(home, "self-update.lock")));
	} finally {
		w.done();
	}
});

test("古い lock（死んだ pid）は取り直す", async () => {
	const w = await world();
	try {
		const home = path.join(w.tmp, "home");
		mkdirSync(home);
		writeFileSync(path.join(home, "self-update.lock"), "999999999");
		assert.deepEqual(
			(await runLocked(w.args, w.deps, home)).map((x) => x.kind),
			["up-to-date"],
		);
	} finally {
		w.done();
	}
});

test("probe は --socket で渡したパスだけを見る", async () => {
	const w = await world();
	try {
		w.push("a.txt", "1");
		// 既定のパスだけに engine がいて、--socket 先に居ない場合は失敗する
		for (const s of w.servers) s.close();
		const dflt = path.join(w.tmp, "engine.sock");
		await w.listen(dflt);
		assert.equal((await runUpdate(w.args, w.deps)).kind, "rolled-back");
	} finally {
		w.done();
	}
});

test("trigger の判定: 設定なし・未マージ・base 違い・repo 違いは skip、すべて一致で run", () => {
	const ok = {
		configured: true,
		prState: "MERGED",
		prBase: "main",
		branch: "main",
		mergedRepo: "Example/Project",
		originUrl: "git@github.com:example/project.git",
	};
	assert.equal(decideTrigger(ok), "run");
	assert.equal(decideTrigger({ ...ok, originUrl: "https://github.com/example/project" }), "run");
	assert.equal(decideTrigger({ ...ok, configured: false }), "skip");
	assert.equal(decideTrigger({ ...ok, prState: "OPEN" }), "skip");
	assert.equal(decideTrigger({ ...ok, prBase: "develop" }), "skip");
	assert.equal(decideTrigger({ ...ok, mergedRepo: "other/project" }), "skip");
	assert.equal(decideTrigger({ ...ok, originUrl: "" }), "skip");
	assert.equal(normalizeRepo("https://github.com/A/b.git"), "a/b");
	assert.equal(normalizeRepo("/local/path"), null);
});

function triggerCli(env: Record<string, string>) {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "dle-su-cli-"));
	const bin = path.join(tmp, "bin");
	mkdirSync(bin);
	const ghLog = path.join(tmp, "gh.log");
	writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${ghLog}'\nexit 1\n`, { mode: 0o755 });
	const home = path.join(tmp, "home");
	mkdirSync(home);
	return { tmp, home, ghLog, bin, env };
}

test("trigger（CLI）: 設定が無い・不正なときは黙って 0 で、gh を呼ばない", () => {
	const cases: (string | Record<string, unknown> | undefined)[] = [
		undefined,
		"{broken",
		{ channelIds: 5 },
		{ selfUpdate: "x" },
		{ selfUpdate: { checkout: "" } },
		{ selfUpdate: { checkout: "rel" } },
		{ selfUpdate: { checkout: "~" } },
		{ selfUpdate: { checkout: "/a", branch: "" } },
		{ selfUpdate: { checkout: "/a", branch: "-x" } },
		{ selfUpdate: { checkout: "/a", service: "" } },
	];
	for (const config of cases) {
		const c = triggerCli({});
		try {
			if (config !== undefined)
				writeFileSync(path.join(c.home, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
			const r = spawnSync(process.execPath, [path.join(root, "src/self-update.ts"), "trigger", "--pr", "5"], {
				encoding: "utf8",
				env: { ...process.env, DLE_HOME: c.home, PATH: `${c.bin}:${process.env.PATH}` },
			});
			assert.equal(r.status, 0, r.stderr);
			assert.equal(r.stdout, "");
			assert.equal(r.stderr, "");
			assert.ok(!existsSync(c.ghLog), JSON.stringify(config));
		} finally {
			rmSync(c.tmp, { recursive: true, force: true });
		}
	}
});

test("socketPath の受け渡し: config.json の値、無ければ既定。runArgv と parseRunArgv は往復する", () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "dle-su-sock-"));
	try {
		writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ selfUpdate: { checkout: "/a" } }));
		const dflt = readSelfUpdateLenient(tmp);
		assert.equal(dflt?.socketPath, socketPath(tmp));
		writeFileSync(
			path.join(tmp, "config.json"),
			JSON.stringify({ socketPath: path.join(tmp, "alt.sock"), selfUpdate: { checkout: "/a" } }),
		);
		const cfg = readSelfUpdateLenient(tmp);
		assert.ok(cfg);
		const argv = runArgv({ ...cfg, repo: "o/r" });
		assert.equal(argv[argv.indexOf("--socket") + 1], path.join(tmp, "alt.sock"));
		assert.deepEqual(parseRunArgv(argv), {
			checkout: "/a",
			service: "dle.service",
			branch: "main",
			socketPath: path.join(tmp, "alt.sock"),
			repo: "o/r",
		});
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
