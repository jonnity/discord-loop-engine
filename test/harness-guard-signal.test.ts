import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	accessSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { classifySignalCommand } from "../src/harness-guard-signal.ts";
import { Ledger, type Project } from "../src/ledger.ts";
import { sessionTargets } from "../src/projects.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const guard = join(root, "bin/harness-guard");
const guidance = join(root, "bin/harness-signal-guidance");
const stop = 'harness-codex stop codex-spec-104 "$WT"';
const pass = [
	"kill 12345",
	"kill $!",
	"kill %1",
	'kill "$pid"',
	'kill -0 "$pid"',
	"kill -9 12345",
	"kill -INT $!",
	"kill -TERM -- 12345",
	'kill "$pids"',
	"cmd & kill $!",
	'kill "$pid" 2>/dev/null || true',
	"2>/dev/null kill -- 12345",
	'x=$((1)); kill "$pid"',
	'cat <<< "$x"; kill "$pid"',
	"echo $((1+2)); kill 12345",
	'echo "$((1 + (2 * $((3 + 4)))))"; kill "$pid"',
	"printf '%s' data 3<<<kill; kill $!",
];
const tmuxDeny = [
	"tmux kill-session -t x",
	"tmux kill-window -t @7",
	"tmux kill-server",
	"tmux -L x kill-server",
	"tmux -Lx -f /dev/null -S /tmp/example.sock kill-session",
	"tmux -N -- kill-window",
	":; tmux kill-session",
	": & tmux -L x kill-server",
	"false || tmux kill-window",
	String.raw`tmux list-windows \; kill-window`,
	"tmux list-windows ';' kill-server",
	String.raw`tmux list-windows\; kill-session`,
	"/usr/bin/tmux killw",
	"tmux kill-serv",
	"tmux kill-sess",
	"tmux 'kill-window'",
	String.raw`tmux kill\-window`,
	'tmux k"ill"-server',
	"sudo tmux -L x kill-server",
	"xargs -0 tmux kill-session",
	"tmux kill-\\\nserver",
	"tmux run-shell 'tmux kill-server'",
	"tmux if-shell true 'kill-server'",
	"tmux if -F '#{pane_active}' 'display-message ok' 'killw'",
	"tmux run -b -C 'list-windows; kill-session'",
	"tmux bind-key x { if-shell true { kill-window } }",
	"tmux set-hook -g pane-exited 'kill-session'",
	"tmux menu 'Run' r { kill-session }",
	"tmux choose-tree 'kill-window -t %%'",
	"tmux source-file /dev/stdin <<< 'kill-server'",
	"tmux sour /dev/stdin <<< 'kill-server'",
	"tmux conf 'kill-server'",
	"tmux comm 'kill-server'",
	"tmux if true 'kill-server'",
	"tmux source-file -q -- /dev/stdin <<< 'kill-server'",
	"tmux source - <<'EOF'\nkill-window\nEOF",
	`${stop}; tmux kill-window`,
];
const tmuxPass = ["tmux list-windows", "tmux -L x display-message -p '#{window_id}'", stop];
const fuserDeny = [
	"fuser -k /tmp/example",
	"fuser -km /tmp/example",
	"fuser --kill /tmp/example",
	"fuser -k -TERM /tmp/example",
	"fuser /tmp/example -k",
];
const fuserPass = ["fuser /tmp/example", "printf '%s' -k"];
const stopArguments = [
	"doas kill -1",
	"pkexec kill -1",
	"flock /tmp/l pkill node",
	"chroot / tmux kill-server",
	"strace kill -1",
	"taskset 1 kill -1",
	"make kill",
	"docker kill name",
	"make fuser",
	"$runner kill -1",
	"runner /bin/kill 12345",
	String.raw`runner ki\ll -1`,
	`runner k''ill -1`,
	`runner pkill"" node`,
	"command -v kill",
	"command -pV kill",
	"xargs -0 printf '%s' kill",
	"xargs -I K -E end printf '%s' kill",
	"printf '%s' then kill -1",
	"echo '{' kill -1",
	"tmux -L kill-server list-windows",
	"printf '%s' kill-window",
	"grep -n kill src/a.ts | head -$((n+1))",
	"echo kill -1 | grep kill",
	"echo kill -1 | bash -c 'cat'",
	"printf '%s\\n' 'echo kill -1' | bash -s -- script-arg",
	"bash < <(printf '%s\\n' 'echo kill -1')",
	"find . -name kill -exec printf '%s' kill {} \\;",
	"parallel echo kill ::: 1 2",
	"watch --exec -- printf '%s' kill",
	"busybox echo kill -1",
	"tmux run-shell 'printf %s kill-server'",
	"tmux if-shell -F '#{kill-window}' 'display-message kill-server'",
	"tmux new-window -n kill-server echo kill -1",
	"tmux bind-key x { display-message kill-window }",
	"tmux menu kill-window k 'display-message kill-window'",
	"echo kill -1 | bash",
	"echo -n kill -1 | bash",
	"xargs --bad kill",
	"bash < <(grep kill input)",
];
const scriptOptionDeny = [
	"script -qc 'kill -1' /dev/null",
	"script -q /dev/null -c 'kill -1'",
	"script /dev/null --command 'kill -1'",
	"script /dev/null --command='kill -1'",
	"script /dev/null -qc 'kill -1'",
	"script /dev/null -qc'kill -1'",
	`script -q "$log" -c 'kill -1'`,
];
const bodyOptionDeny = [
	"bash -c -e 'kill -1'",
	"bash -c -- 'kill -1'",
	"bash -co errexit 'kill -1'",
	"bash -eo errexit -c 'kill -1'",
	"sh -c -o errexit 'kill -1'",
	"sh -c -- 'kill -1'",
	"source -- /dev/stdin arg -p <<< 'kill -1'",
	". -- /dev/fd/0 arg -p <<< 'kill -1'",
	"trap 'kill -1' EXIT -p",
	"parallel -j2 -- ::: 'kill -1'",
	"eval -- 'kill -1'",
	"su root -- -c 'kill -1'",
	"su - root -- -c 'kill -1'",
	"su root -s /bin/sh -- -c 'kill -1'",
	"runuser root -- -c 'kill -1'",
	"tmux split 'kill -1'",
	"tmux split -d 'kill -1'",
	"tmux spli 'kill -1'",
	"tmux pipe 'kill -1'",
	"tmux pip -o 'kill -1'",
	"tmux run 'kill -1'",
	"tmux new-s 'kill -1'",
	"tmux respawn-p -k 'kill -1'",
];
const bodyOptionPass = [
	"su root -- -c 'printf ok'",
	"su - root -- -c 'printf ok'",
	"runuser root -- -c 'printf ok'",
	"tmux sour /dev/stdin <<< 'display-message ok'",
	"tmux split 'printf ok'",
	"tmux pipe 'printf ok'",
	"tmux conf 'display-message ok'",
	"tmux comm 'display-message ok'",
	"tmux disp display-message",
	"script -q /dev/null -c 'printf ok'",
	"script /dev/null --command 'printf ok'",
	"script /dev/null --command='printf ok'",
	"script /dev/null -qc'printf ok'",
	"bash -c -- 'printf ok'",
	"sh -co errexit 'printf ok'",
	"source -- /dev/stdin arg -p <<< 'printf ok'",
	". -- /dev/fd/0 arg -p <<< 'printf ok'",
	"trap -- 'printf ok' EXIT",
	"parallel -j2 -- ::: 'printf ok'",
	"tmux source-file -q -- /dev/stdin <<< 'display-message ok'",
	"eval -- 'printf ok'",
];
const bodyOptionData = [
	`script /dev/null --command 'printf %s "kill -1"'`,
	`script /dev/null -qc'printf %s "kill -1"'`,
	`script --log-out '--command=kill -1' -c 'printf ok'`,
	`script /dev/null -c 'printf %s "kill -1"' --`,
	"bash -c 'printf ok' arg -c 'kill -1'",
	"sh -c 'printf ok' arg -c 'kill -1'",
	"trap -p 'kill -1'",
	`parallel 'printf %s "kill -1"' -j2 ::: arg`,
	`eval -- 'printf %s "kill -1"'`,
];
const quotedData = [
	`grep "kill -1"`,
	`git commit -m "fix pkill"`,
	"printf '%s' 'kill -1'",
	"python3 -c 'import os; os.kill(-1,9)'",
];
const other = [
	"env X=1 printf ok",
	`bash -c 'printf "%s" "kill -1"'`,
	"command -v 'kill'",
	"command -pV 'kill'",
	"xargs -0 printf '%s' 'kill'",
	"xargs -I K -E end printf '%s' 'kill'",
	...quotedData,
	...bodyOptionPass,
	...bodyOptionData,
	"printf '%s' skill kill-switch",
	`fmt --pattern="kill -1"`,
	"printf '%s' 'fuser'",
	"bash -- /dev/stdin <<< 'printf ok'",
	`source /dev/stdin <<< 'grep "kill -1"'`,
	`trap 'printf "%s" "kill -1"' EXIT`,
	`parallel ::: 'printf %s "kill -1"'`,
	`parallel --arg-file-sep INPUT INPUT 'kill -1'`,
	`tmux source-file /dev/stdin <<< 'display-message "kill-server"'`,
	`script -c 'printf %s "kill -1"' /dev/null`,
	"printf '%s' then 'kill' -1",
	"# kill -1",
	"echo '$(kill -1)'",
	"cat <<'EOF'\n$(kill -1)\nEOF",
	"cat <<EOF\nkill -1\n\\$(kill -1)\nEOF",
	"cat 3<<-ONE <<'TWO'\n\tplain kill -1\n\tONE\n$(kill -1)\nTWO\n",
	"echo '{' 'kill' -1",
	"case x in kill) :;; esac",
	"fuser -- -k",
	"tmux -L 'kill-server' list-windows",
	"printf '%s' 'kill-window'",
	"grep -n 'kill' src/a.ts | head -$((n+1))",
	'echo $((1+2)) && git commit -m "fix kill bug"',
	"cat <<< 'kill -1'",
	"echo 'kill -1' | grep 'kill'",
	"echo 'kill -1' | bash -c 'cat'",
	String.raw`printf '%s\n' 'echo "kill -1"' | bash -s -- script-arg`,
	"bash <<'EOF'\nprintf '%s' 'kill -1'\nEOF",
	"bash 3<<< 'kill -1' <<< 'printf ok'",
	"bash -c 'cat' <<< 'kill -1'",
	String.raw`bash < <(printf '%s\n' 'echo "kill -1"')`,
	"find . -name 'kill' -exec printf '%s' 'kill' {} \\;",
	`parallel 'echo "kill"' ::: 1 2`,
	"watch --exec -- printf '%s' 'kill'",
	"busybox echo 'kill' -1",
	`tmux run-shell 'printf %s "kill-server"'`,
	`tmux if-shell -F '#{kill-window}' 'display-message "kill-server"'`,
	"tmux new-window -n 'kill-server' echo 'kill' -1",
	"tmux bind-key x { display-message 'kill-window' }",
	`tmux menu 'kill-window' k 'display-message "kill-window"'`,
	...tmuxPass,
	...fuserPass,
];
const negative = [
	"kill -1",
	"kill -- -42",
	"kill -9 -1",
	"kill -TERM -- -1",
	": & kill -1",
	":; kill -1",
	": && kill -1",
	"false || kill -1",
	": | kill -1",
	": |& kill -1",
	":\nkill -1",
	"(kill -1)",
	"{ kill -1; }",
	"( : ); kill -1",
	"{ :; }; kill -1",
	"kill -1 2>/dev/null || true",
	"2>/dev/null kill -1",
	": 2>&1; kill -1",
	': >"$(kill -1)"',
	"if kill -1; then :; fi",
	"while kill -1; do :; done",
	"until kill -1; do :; done",
	"if :; then :; elif kill -1; then :; fi",
	"if :; then :; else kill -1; fi",
	"! kill -1",
	"X=1 kill -1",
	"for i in 1; do kill -1; done",
	"if :; then kill -1; fi",
	`echo "$(kill -1)"`,
	`echo "$(printf '%s' "$(kill -1)")"`,
	'echo "`kill -1`"',
	"cat <<EOF\n$(kill -1)\nEOF",
	"cat <<EOF\n`kill -1`\nEOF",
	"cat <<-EOF\n\t$(kill -1)\n\tEOF",
	"cat <(kill -1)",
	"f() { kill -1; }",
	"function f { kill -1; }",
	"case x in (x|y) kill -1;; esac",
	`echo "\${name:-$(kill -1)}"`,
	"echo $(( $(kill -1) + 1 ))",
	'cat <<< "$((1 + $(kill -1)))"',
	"X=(a $(kill -1)); printf ok",
	"echo hi &&\nkill -1",
	"for ((i = 0; i < 1; i++)); do kill -1; done",
	"cat <<EOF\nEO\\\nF\nkill -1",
	"cat <<EO\\\nF\n$(kill -1)\nEOF",
];
const wrapped = [
	"sudo -u nobody -- kill 12345",
	"bash -c 'kill 12345'",
	"env X=1 timeout 3 command kill $!",
	"env - kill 12345",
	'builtin kill "$pid"',
	"exec -- /bin/kill 12345",
	"eval 'kill -1'",
	"time -p kill 12345",
	"time -p -- kill 12345",
	"time -p (kill 12345)",
	"nice -n 5 nohup kill 12345",
	"tmux -c 'kill 12345'",
	"xargs -0 bash -c 'kill 12345'",
	"sudo -Hnu nobody kill 12345",
	"sudo X=1 kill 12345",
	"command -p kill 12345",
	"coproc kill 12345",
	"coproc task { kill -1; }",
	'zsh -c "kill -1"',
	'su -c "kill -1"',
	"su nobody -c 'kill 12345'",
	"setsid kill -1",
	"stdbuf -o0 kill -1",
	"nsenter -t 1 kill -1",
	"busybox kill -1",
	"busybox sh -c 'kill 12345'",
	"watch kill -1",
	"watch -n 2 'kill -1'",
	"systemd-run kill -1",
	"systemd-run -p Type=exec --unit=fixture kill -1",
	"find . -exec kill {} \\;",
	"find . -execdir env kill {} +",
	"find . -ok kill 12345 \\;",
	"parallel kill ::: 1 2",
	"parallel -j2 'kill {}' ::: 1 2",
	"printf '%s\\n' 'kill 12345' | sh -s",
	"printf 'kill 12345\\n' | sh",
	"echo -n 'kill -1' | bash",
	"echo 'kill -1' | env bash",
	"bash <<EOF\nkill -1\nEOF",
	"bash <<-'EOF'\n\tkill -1\n\tEOF",
	"bash <<< 'kill -1'",
	"bash < <(printf '%s\\n' 'kill -1')",
	"cat <<'EOF' | bash\nkill 12345\nEOF",
	"tmux if-shell 'kill -1' 'display-message ok'",
	"tmux new-window 'kill -1'",
	"tmux splitw -t pane env kill 12345",
	"tmux respawn-pane -k 'kill -1'",
	"tmux respawn-window -k -- kill -1",
	"tmux popup -E 'kill -1'",
	"tmux pipep -o 'kill -1'",
	"bash /dev/stdin <<< 'kill -1'",
	"bash -- /dev/stdin <<< 'kill -1'",
	"source /dev/stdin <<< 'kill -1'",
	". /dev/fd/0 <<< 'kill -1'",
	"/dev/stdin <<'EOF'\n#!/bin/bash\nkill -1\nEOF",
	"source <(printf '%s\\n' 'kill -1')",
	"bash -- <(printf '%s\\n' 'kill -1')",
	"parallel ::: 'kill -1'",
	"parallel ::: 'printf ok' 'kill -1'",
	"parallel --arg-sep INPUT INPUT 'kill -1'",
	"printf '%s\\n' 'kill -1' | parallel",
	"trap 'kill -1' EXIT",
	"trap -- 'kill -1' ERR",
	"script -c 'kill -1' /dev/null",
	"script --command='kill -1' /dev/null",
	...scriptOptionDeny,
	...bodyOptionDeny,
];
const refused = {
	pkill: ["pkill", "x=$(pkill node)", "sh -lc 'pkill node'", "su -l root -- -c 'pkill node'", "kill 12345; pkill node"],
	killall: ["killall", "/usr/bin/'killall' name"],
	"xargs-kill": [
		"xargs kill",
		"xargs -r kill",
		"xargs -n1 kill",
		"xargs -I{} kill",
		"xargs -I{} kill {}",
		"xargs -0 kill",
		"xargs --max-args=1 -- /bin/kill",
	],
	"fuser-kill": fuserDeny,
	"tmux-kill": tmuxDeny,
	"alternate-kill": [
		"/bin/kill 12345",
		String.raw`\kill 12345`,
		"'kill' 12345",
		'k"ill" 12345',
		"A=1 B=2 /bin/kill 12345",
		String.raw`$'ki\154l' 12345`,
	],
	"wrapped-kill": wrapped,
	"stop-word": stopArguments,
	"command-substitution": [
		"kill $(printf 12345)",
		"kill `printf 12345`",
		"kill -INT $(printf 12345)",
		"kill -INT `printf 12345`",
	],
	"missing-target": ["kill", 'kill ""', "kill ''", "kill -9 --"],
	"zero-target": ["kill 0", "kill -9 0"],
	"negative-target": negative,
	"unquoted-variable": ["kill $pid", "kill $pids", "kill -9 $pid", "kill -TERM $pids"],
	"multiple-targets": ["kill 12345 12346", "kill -9 12345 12346", 'kill "$pid" "$other"'],
	"unlisted-option": [
		"kill -HUP 12345",
		"kill -15 12345",
		"kill -SIGTERM 12345",
		"kill -s TERM 12345",
		"kill -n 9 12345",
		"kill -l",
		"kill -0 -9 12345",
	],
	"unlisted-target": ["kill abc", "kill 001", 'kill "$pid $other"', `kill "\${pid}"`, "kill %2", "kill $((1+2))"],
};
const failureMessage = "harness-guard: 入力の構文を解析できず、停止コマンドに該当しうる語があるため止めました。\n";

test("T1: 停止構文、許可形、データと解析異常を区別する", () => {
	for (const [reason, examples] of Object.entries(refused)) {
		for (const example of examples) assert.deepEqual(classifySignalCommand(example), { kind: "deny", reason }, example);
	}
	for (const example of pass) assert.deepEqual(classifySignalCommand(example), { kind: "allow-listed" }, example);
	for (const example of other) assert.deepEqual(classifySignalCommand(example), { kind: "unrelated" }, example);
	for (const [example, reason] of [
		["printf '", "syntax"],
		["xargs --bad 'kill'", "wrapper"],
		["tmux -L", "wrapper"],
		["printf ok &&", "syntax"],
		["if :; then :", "syntax"],
		["cat <<EOF\ntext", "syntax"],
		["echo $((1); kill 12345", "syntax"],
		['bash <<< "$code kill"', "wrapper"],
		['tmux if-shell true "$command kill-window"', "wrapper"],
		["bash < <(grep 'kill' input)", "wrapper"],
		["x".repeat(256 * 1024 + 1), "limit"],
		[`${"( ".repeat(65)}: ${") ".repeat(65)}`, "limit"],
		["printf a\0b", "input"],
	])
		assert.deepEqual(classifySignalCommand(example ?? ""), { kind: "indeterminate", reason }, example?.slice(0, 60));
	assert.deepEqual(classifySignalCommand("pkill; killall; printf '"), { kind: "deny", reason: "pkill" });
	assert.deepEqual(classifySignalCommand("pkill $(kill -1)"), { kind: "deny", reason: "pkill" });
	assert.deepEqual(classifySignalCommand(`tmux if-shell "$condition" "$command" 'kill-server'`), {
		kind: "deny",
		reason: "tmux-kill",
	});
});

function fixture(run: (dir: string, env: NodeJS.ProcessEnv) => void) {
	const dir = mkdtempSync(join(tmpdir(), "guard-signal-"));
	try {
		run(dir, {
			...process.env,
			DLE_HOME: join(dir, "engine"),
			DLE_SOCKET: join(dir, "engine.sock"),
			DLE_PROJECT: "fixture",
			DLE_LOOP: "harness",
			DLE_ROLE: "worker",
			HARNESS_CONFIG: undefined,
			DLE_CONFIG_HOME: undefined,
			CLAUDE_PROJECT_DIR: dir,
			BASH_ENV: undefined,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(existsSync(dir), false);
}

function invoke(file: string, dir: string, env: NodeJS.ProcessEnv, input: string | Buffer, args: string[] = []) {
	const io = mkdtempSync(join(dir, "io-"));
	const stdin = join(io, "stdin");
	writeFileSync(stdin, input);
	const stdout = join(io, "stdout");
	const stderr = join(io, "stderr");
	const outFd = openSync(stdout, "w");
	const errFd = openSync(stderr, "w");
	try {
		const result = spawnSync(file, args, {
			cwd: dir,
			env,
			input: readFileSync(stdin),
			shell: false,
			stdio: ["pipe", outFd, errFd],
		});
		assert.ifError(result.error);
		assert.equal(result.signal, null);
		return { status: result.status, out: readFileSync(stdout, "utf8"), err: readFileSync(stderr, "utf8") };
	} finally {
		closeSync(outFd);
		closeSync(errFd);
	}
}

const hookInput = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });
const clean = { status: 0, out: "", err: "" };
const refusal = (reason: string) =>
	reason === "stop-word"
		? "harness-guard: 停止語を含む引数を止めました（stop-word）。make kill や docker kill も対象です。検索や表示に使う文字列は引用してください。\n"
		: `harness-guard: 停止コマンドを止めました（${reason}）。対象の所属と同一性を確認してください。Codex の窓には harness-codex stop を使ってください。\n`;

function expectGuard(dir: string, env: NodeJS.ProcessEnv, input: string, reason?: string) {
	assert.deepEqual(
		invoke(guard, dir, env, input),
		reason === undefined ? clean : { status: 2, out: "", err: reason },
		input.slice(0, 150),
	);
}

for (const [loop, config] of [
	["harness", "repo"],
	["harness", "engine"],
	["harness", "none"],
	["native", "repo"],
	["native", "none"],
] as const) {
	test(`T2: ${loop}/${config} worker の hook で全 fixture を評価する`, () =>
		fixture((dir, env) => {
			env.DLE_LOOP = loop;
			if (config !== "none") {
				const configDir = config === "repo" ? join(dir, ".claude") : join(dir, "engine/projects/fixture");
				mkdirSync(configDir, { recursive: true });
				writeFileSync(join(configDir, "harness.json"), "{}");
			}
			for (const [reason, examples] of Object.entries(refused)) {
				for (const command of examples) expectGuard(dir, env, hookInput(command), refusal(reason));
			}
			for (const command of [...pass, ...other]) expectGuard(dir, env, hookInput(command));
			const marker = join(dir, "never-executed");
			expectGuard(dir, env, hookInput(`kill "$(touch '${marker}'; printf 12345)"`), refusal("command-substitution"));
			expectGuard(dir, env, hookInput(`echo "$(touch '${marker}'; kill -1)"`), refusal("negative-target"));
			expectGuard(dir, env, hookInput(`bash <<'EOF'\ntouch '${marker}'; kill -1\nEOF`), refusal("wrapped-kill"));
			expectGuard(dir, env, hookInput(`tmux new-window "touch '${marker}'; kill -1"`), refusal("wrapped-kill"));
			assert.equal(existsSync(marker), false);
			for (const role of ["concierge", undefined]) expectGuard(dir, { ...env, DLE_ROLE: role }, hookInput("kill -1"));
		}));
}

test("T3: 判定器の異常時は停止語を照合し、旧ガードに接続する", () =>
	fixture((dir, env) => {
		const stubs = join(dir, "stubs");
		mkdirSync(stubs);
		mkdirSync(join(dir, ".claude"));
		writeFileSync(join(dir, ".claude/harness.json"), "{}");
		writeFileSync(
			join(stubs, "node"),
			[
				"#!/usr/bin/env bash",
				'case "$1" in',
				'*/harness-guard-signal.ts) cat >/dev/null; printf "%b" "$STUB_OUTPUT"; exit "$STUB_STATUS" ;;',
				'*) exec "$REAL_NODE" "$@" ;;',
				"esac",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		const faultEnv = { ...env, PATH: `${stubs}:${env.PATH}`, REAL_NODE: process.execPath };
		const merge = invoke(guard, dir, { ...env, DLE_ROLE: undefined }, hookInput("gh pr merge 5"));
		assert.match(merge.err, /harness-merge <issue>/);
		assert.equal(merge.status, 2);
		assert.equal(merge.out, "");
		for (const [status, output] of [
			["127", ""],
			["3", ""],
			["1", ""],
			["0", "extra"],
			["2", "unknown\\n"],
			["2", "pkill\\n\\n"],
			["2", "pkill\\n\\0"],
			["2", "pkill"],
			["0", "pkill\\n"],
		] as const) {
			const fault = { ...faultEnv, STUB_STATUS: status, STUB_OUTPUT: output };
			expectGuard(dir, fault, hookInput('kill "$pid"'), failureMessage);
			for (const command of ["printf ok", "printf skill", ...tmuxPass]) expectGuard(dir, fault, hookInput(command));
			expectGuard(dir, fault, hookInput("gh pr merge 5"), merge.err);
			expectGuard(dir, { ...fault, DLE_LOOP: "native" }, hookInput("gh pr merge 5"));
		}
		const broken = { ...faultEnv, STUB_STATUS: "3", STUB_OUTPUT: "" };
		for (const command of [
			...tmuxDeny,
			...fuserDeny,
			...wrapped,
			...stopArguments,
			...quotedData,
			...bodyOptionData,
			"kill 12345",
			"printf '%s' 'kill-window'",
			"tmux -L 'kill-server' list-windows",
		]) {
			expectGuard(dir, broken, hookInput(command), failureMessage);
		}
		for (const command of fuserPass) expectGuard(dir, broken, hookInput(command));
		for (const command of [
			...bodyOptionPass,
			"printf '%s' skill kill-switch",
			"bash -- /dev/stdin <<< 'printf ok'",
			"trap 'printf ok' EXIT",
		])
			expectGuard(dir, broken, hookInput(command));
		for (const input of [
			hookInput("printf ' kill"),
			hookInput("echo $((1); kill 12345"),
			hookInput('bash <<< "$code kill"'),
			hookInput('tmux if-shell true "$command kill-window"'),
			hookInput("bash < <(grep 'kill' input)"),
			hookInput("xargs --bad 'kill'"),
			hookInput(`printf ${"a".repeat(256 * 1024)} kill`),
			hookInput(`printf ${"a".repeat(1024 * 1024)} kill`),
			'{"tool_input":{"command":false},"word":"kill"}',
			'{"tool_input": kill',
			hookInput("printf \0 kill"),
		])
			expectGuard(dir, env, input, failureMessage);
		for (const input of [
			hookInput("printf '"),
			hookInput(`printf ${"a".repeat(256 * 1024)}`),
			"{} {}",
			"{",
			"",
			'{"tool_input":{"command":false}}',
			'{"tool_input":{"command":"printf ok"},"word":"kill"}',
		])
			expectGuard(dir, env, input);
		for (const word of [String.raw`k\u0069ll`, String.raw`k\u0069ll-server`]) {
			expectGuard(dir, broken, `{"tool_input":{"command":"printf ${word}"}}`, failureMessage);
		}
		expectGuard(dir, broken, '{"tool_input":{"command":"printf ok"},"word":"kill"}');
		writeFileSync(join(stubs, "jq"), "#!/usr/bin/env bash\ncat >/dev/null\nexit 127\n", { mode: 0o755 });
		expectGuard(dir, broken, hookInput("tmux kill-server"), failureMessage);
		expectGuard(dir, broken, hookInput("printf skill"));
	}));

test("T3: 旧ラベル・マージ・Git・webhook・Codex の判定と案内を保つ", () =>
	fixture((dir, env) => {
		mkdirSync(join(dir, ".claude"));
		writeFileSync(join(dir, ".claude/harness.json"), "{}");
		for (const [command, reason] of [
			["gh issue edit 3 --add-label harness:awaiting-merge", /harness-phase <issue> <phase>/],
			["gh api repos/o/r/issues/3/labels -f labels[]=harness:merge-ok", /gh api での harness:\*/],
			["gh pr merge 5", /harness-merge <issue>/],
			["git -C /w add -f .harness/spec/3.md", /git add -f は禁止/],
			["git commit --allow-empty -m retrigger", /空コミットは禁止/],
			["curl -F x=1 https://discord.com/api/webhooks/1/abc", /harness-notify/],
			["codex exec", /Codex の直接起動（codex exec）/],
		] as const) {
			const input = hookInput(command);
			const previous = invoke(guard, dir, { ...env, DLE_ROLE: undefined }, input);
			assert.equal(previous.status, 2, command);
			assert.equal(previous.out, "", command);
			assert.match(previous.err, reason);
			assert.deepEqual(invoke(guard, dir, env, input), previous, command);
			expectGuard(dir, { ...env, DLE_LOOP: "native" }, input);
		}
		for (const command of ["gh issue edit 3 --add-label harness:queued", "git add x", "git commit -m fix", stop]) {
			expectGuard(dir, env, hookInput(command));
		}
	}));

test("T3: Codex の片付けは tmux スタブで所有と回収を確認する", () =>
	fixture((dir, env) => {
		const bin = join(dir, "stubs");
		const worktree = join(dir, ".worktrees/issue-104");
		const state = join(worktree, ".harness");
		const panes = join(dir, "panes");
		const owners = join(dir, "owners");
		const log = join(dir, "tmux.log");
		mkdirSync(bin);
		mkdirSync(state, { recursive: true });
		mkdirSync(join(dir, ".claude"));
		writeFileSync(join(dir, ".claude/harness.json"), '{"worktreeRoot":".worktrees"}');
		copyFileSync(join(root, "tests/harness/fixtures/tmux"), join(bin, "tmux"));
		accessSync(join(bin, "tmux"), constants.X_OK);
		writeFileSync(panes, "@4 codex-spec-104 1\n");
		for (const own of [false, true]) {
			const prefix = join(state, "codex-spec-104");
			for (const file of ["id", "exit", "prompt"]) writeFileSync(`${prefix}.${file}`, "@4\n");
			writeFileSync(log, "");
			writeFileSync(owners, `@4 ${own ? worktree : dir}\n`);
			const result = invoke(
				join(root, "bin/harness-codex"),
				dir,
				{ ...env, PATH: `${bin}:${env.PATH}`, TMUX_STUB_PANES: panes, TMUX_STUB_OWNERS: owners, TMUX_STUB_LOG: log },
				"",
				["stop", "codex-spec-104", worktree],
			);
			assert.equal(result.status, 0, result.err);
			assert.equal(result.err, "");
			if (own) assert.equal(result.out, "");
			else assert.match(result.out, /^not-killed:/);
			assert.equal(readFileSync(log, "utf8").split("\n").includes("kill-window -t @4"), own);
			for (const file of ["id", "exit", "prompt"]) assert.equal(existsSync(`${prefix}.${file}`), false);
		}
	}));

test("T4: hook の構成、実行権、開始時の同一文脈と異常系を確認する", () =>
	fixture((dir, env) => {
		const { hooks } = JSON.parse(readFileSync(join(root, "hooks/hooks.json"), "utf8"));
		assert.deepEqual(hooks, {
			PreToolUse: [
				{ matcher: "Bash", hooks: [{ type: "command", command: `"\${CLAUDE_PLUGIN_ROOT}"/bin/harness-guard` }] },
			],
			SessionStart: [{ hooks: [{ type: "command", command: `"\${CLAUDE_PLUGIN_ROOT}"/bin/harness-signal-guidance` }] }],
			SubagentStart: [
				{ hooks: [{ type: "command", command: `"\${CLAUDE_PLUGIN_ROOT}"/bin/harness-signal-guidance` }] },
			],
		});
		for (const file of [guard, guidance]) {
			accessSync(file, constants.X_OK);
			assert.deepEqual(invoke("bash", dir, env, "", ["-n", file]), clean);
		}
		const contexts = ["SessionStart", "SubagentStart"].map((hook_event_name) => {
			const result = invoke(guidance, dir, env, JSON.stringify({ hook_event_name }));
			assert.equal(result.status, 0, result.err);
			assert.equal(result.err, "");
			const { hookSpecificOutput } = JSON.parse(result.out);
			assert.deepEqual(hookSpecificOutput, {
				hookEventName: hook_event_name,
				additionalContext: hookSpecificOutput.additionalContext,
			});
			return hookSpecificOutput.additionalContext;
		});
		assert.equal(contexts[0], contexts[1]);
		for (const content of [
			"所属",
			"同一性",
			"systemd",
			"負数",
			"-INT、-TERM、-9、-0",
			"委譲先",
			"make kill",
			"docker kill",
			"検索や表示に使う文字列は引用",
			"trap、source、標準入力",
			"script -c",
			"静的な tmux 命令列",
			"tmux kill-session",
			"tmux kill-window",
			"tmux kill-server",
			"harness-codex stop",
			"人の確認",
			"文字列",
		])
			assert.ok(contexts[0].includes(content), content);
		for (const role of ["concierge", undefined])
			assert.deepEqual(invoke(guidance, dir, { ...env, DLE_ROLE: role }, "{"), clean);
		const invalid = {
			status: 1,
			out: "",
			err: "harness-signal-guidance: 開始時の停止操作の指示を生成できませんでした。\n",
		};
		const valid = '{"hook_event_name":"SessionStart"}';
		for (const input of [
			"",
			"{",
			"[]",
			"{}",
			'{"hook_event_name":3}',
			'{"hook_event_name":"PreToolUse"}',
			`${valid}\n${valid}`,
		]) {
			assert.deepEqual(invoke(guidance, dir, env, input), invalid);
		}
		writeFileSync(
			join(dir, "jq"),
			'#!/usr/bin/env bash\nif [ "$1" = -ers ]; then cat >/dev/null; echo SessionStart; else printf garbage; exit 1; fi\n',
			{ mode: 0o755 },
		);
		assert.deepEqual(invoke(guidance, dir, { ...env, PATH: `${dir}:${env.PATH}` }, valid), invalid);
	}));

test("T4: 全3モードの worker 起動文字列にロールと channel が渡る", () =>
	fixture((dir) => {
		writeFileSync(join(dir, "config.json"), '{"channelIds":["1"],"allowedUserIds":["2"]}');
		const ledger = new Ledger(dir);
		const cfg = loadConfig(dir);
		const worker: Project = { name: "fixture", repo: "x/y", path: dir, mode: "harness", active: true, addedAt: "" };
		const [, onboard, native] = sessionTargets(
			cfg,
			[worker, { ...worker, name: "native", mode: "native", initialPrompt: "/native" }],
			ledger,
		);
		mkdirSync(join(dir, ".claude"));
		writeFileSync(join(dir, ".claude/harness.json"), "{}");
		const [, ready] = sessionTargets(cfg, [worker], ledger);
		assert.match(onboard?.initialPrompt ?? "", /:onboard/);
		assert.equal(native?.initialPrompt, "/native");
		assert.equal(ready?.initialPrompt, cfg.worker.initialPrompt);
		for (const [target, loop] of [
			[onboard, "harness"],
			[ready, "harness"],
			[native, "native"],
		] as const) {
			assert.match(target?.command ?? "", /DLE_ROLE=worker/);
			assert.match(target?.command ?? "", new RegExp(`DLE_LOOP=${loop}`));
			assert.match(
				target?.command ?? "",
				/--(dangerously-load-development-)?channels plugin:discord-loop-engine@discord-loop-engine/,
			);
		}
	}));

test("T1: 内部 CLI の単一 JSON・型・符号化・終了値を照合する", () =>
	fixture((dir, env) => {
		const call = (input: string | Buffer) =>
			invoke(process.execPath, dir, env, input, [join(root, "src/harness-guard-signal.ts")]);
		assert.deepEqual(call(hookInput("kill 123")), clean);
		assert.deepEqual(call(hookInput("kill -9 -1")), { status: 2, out: "negative-target\n", err: "" });
		for (const input of [
			"",
			"null",
			"[]",
			"{}",
			'{"tool_input":{"command":42}}',
			"{}\n{}",
			Buffer.from([0xff]),
			hookInput("printf \0"),
			hookInput("echo \ud800"),
			hookInput("a".repeat(1024 * 1024)),
		]) {
			assert.deepEqual(call(input), { status: 3, out: "", err: "" });
		}
	}));
