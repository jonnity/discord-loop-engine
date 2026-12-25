#!/usr/bin/env bash
#
# discord-loop-engine のスクリプトのテスト（ネットワーク・GitHub 不要な範囲）。
# 何を保証するか:
#   - harness-notify の payload にプロジェクト名とリンクが必ず入る（共通チャンネルで見分けられる）
#   - webhook 未設定は既定で失敗になり、notify.required=false のときだけ skip になる
#   - リンク・タイトル無しの通知は送らない
#   - harness-guard がハーネスの入口を迂回するコマンドを止め、通常のコマンドは通す
#   - harness-config が既定値と設定値を返す
#   - harness-hook がフェーズの差し込み口を順に実行し、最初の失敗で止め、置換と環境変数を渡す
#   - harness-gate が gate の後に hooks.beforePR を実行し、失敗を結果に含める

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BIN="$ROOT/bin"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 実行中の engine（worker の中で走らせる場合）の環境を拾わない。拾うと harness-notify / harness-phase が
# 実 engine のソケットに繋がり、本物の Discord に投稿してしまう
unset DLE_ROLE DLE_PROJECT DLE_LOOP DLE_ISSUE_LOOP_WAKE DLE_CONFIG_HOME DISCORD_WEBHOOK_URL DISCORD_BOT_TOKEN HARNESS_CONFIG
export DLE_HOME="$TMP/iso-home"
export DLE_SOCKET="$DLE_HOME/engine.sock"
mkdir -p "$DLE_HOME"
reject_fetch_url="$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "$ROOT/tests/harness/fixtures/reject-fetch.ts")" || exit "$?"
export NODE_OPTIONS="${NODE_OPTIONS:-} --import=$reject_fetch_url"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok   - $1"; }
ng() { fail=$((fail + 1)); echo "FAIL - $1"; }
check() { if eval "$2"; then ok "$1"; else ng "$1"; fi; }

check "isolate: engine のソケットは一時ディレクトリで、存在しない" '[ "$DLE_SOCKET" = "$TMP/iso-home/engine.sock" ] && [ ! -S "$DLE_SOCKET" ]'

# --- テスト用プロジェクト ------------------------------------------------------
PROJ="$TMP/proj"
mkdir -p "$PROJ/.claude"
git -C "$PROJ" init -q
cat >"$PROJ/.claude/harness.json" <<'EOF'
{ "project": "kishimen-tool", "repo": "jonnity/kishimen-tool", "maxParallel": 2, "notify": { "envFiles": [".env"] } }
EOF
export CLAUDE_PROJECT_DIR="$PROJ"
unset DISCORD_WEBHOOK_URL

# --- harness-config -------------------------------------------------------------
check "config: 設定値を返す" '[ "$("$BIN/harness-config" .maxParallel 3)" = 2 ]'
check "config: 未定義は既定値" '[ "$("$BIN/harness-config" .worktreeRoot .worktrees)" = .worktrees ]'

# --- harness-notify payload --------------------------------------------------
payload="$(cd "$PROJ" && "$BIN/harness-notify" --event merge-request --title "採点の修正" \
	--url "https://github.com/jonnity/kishimen-tool/pull/5#issuecomment-1" --issue 3 --pr 5 --body "判定 ✅" --dry-run)"
check "notify: 送信者名がプロジェクト名" '[ "$(jq -r .username <<<"$payload")" = kishimen-tool ]'
check "notify: 本文先頭にプロジェクト名" 'jq -r .content <<<"$payload" | head -n1 | grep -q "^\*\*\[kishimen-tool\]\*\*"'
check "notify: 本文にリンク" 'jq -r .content <<<"$payload" | grep -q "<https://github.com/jonnity/kishimen-tool/pull/5#issuecomment-1>"'
check "notify: 要対応の種別は返信を促す" 'jq -r .content <<<"$payload" | grep -q "返信"'
check "notify: embed タイトルがリンク先" '[ "$(jq -r ".embeds[0].url" <<<"$payload")" = "https://github.com/jonnity/kishimen-tool/pull/5#issuecomment-1" ]'
check "notify: embed author がプロジェクト" '[ "$(jq -r ".embeds[0].author.name" <<<"$payload")" = kishimen-tool ]'
check "notify: Issue と PR のリンク欄" '[ "$(jq -r "[.embeds[0].fields[].value] | join(\" \")" <<<"$payload")" = "[#3](https://github.com/jonnity/kishimen-tool/issues/3) [#5](https://github.com/jonnity/kishimen-tool/pull/5)" ]'
check "notify: メンションしない" '[ "$(jq -c .allowed_mentions <<<"$payload")" = "{\"parse\":[]}" ]'
check "notify: 見出しに Issue 番号" 'jq -r ".embeds[0].title" <<<"$payload" | grep -q "#3 採点の修正"'

info="$(cd "$PROJ" && "$BIN/harness-notify" --event merged --title t --url https://example.com --dry-run)"
check "notify: 情報系は返信を促さない" '! jq -r .content <<<"$info" | grep -q "返信"'

override="$(cd "$TMP" && CLAUDE_PROJECT_DIR="$TMP" "$BIN/harness-notify" --event info --title t --url https://e.x --repo jonnity/oogiri-doc --dry-run)"
check "notify: 設定が無くても --repo からプロジェクト名" '[ "$(jq -r .username <<<"$override")" = oogiri-doc ]'

(cd "$PROJ" && "$BIN/harness-notify" --event info --title t --dry-run) >/dev/null 2>&1
check "notify: URL 無しは拒否" '[ $? -eq 2 ]'
(cd "$PROJ" && "$BIN/harness-notify" --event nope --title t --url https://e.x --dry-run) >/dev/null 2>&1
check "notify: 不明な種別は拒否" '[ $? -eq 2 ]'
for bad in "--event merged --dispatch D-3" "--event info --dispatch abc" "--event info --dispatch D-0"; do
	# shellcheck disable=SC2086
	(cd "$PROJ" && "$BIN/harness-notify" $bad --title t --url https://e.x --dry-run) >/dev/null 2>&1
	check "notify: --dispatch の不正は拒否（$bad）" '[ $? -eq 2 ]'
done
dry="$(cd "$PROJ" && "$BIN/harness-notify" --event info --title t --url https://e.x --dry-run)"
dry_d="$(cd "$PROJ" && "$BIN/harness-notify" --event info --dispatch D-3 --title t --url https://e.x --dry-run)"
check "notify: --dispatch があっても dry-run の payload は変わらない" '[ "$(jq -S "del(.embeds[0].timestamp)" <<<"$dry")" = "$(jq -S "del(.embeds[0].timestamp)" <<<"$dry_d")" ]'

(cd "$PROJ" && "$BIN/harness-notify" --event info --title t --url https://e.x) >/dev/null 2>&1
check "notify: webhook 未設定は既定で失敗(3)" '[ $? -eq 3 ]'

jq '.notify.required = false' "$PROJ/.claude/harness.json" >"$TMP/h.json" && mv "$TMP/h.json" "$PROJ/.claude/harness.json"
(cd "$PROJ" && "$BIN/harness-notify" --event info --title t --url https://e.x) >/dev/null 2>&1
check "notify: required=false なら skip(0)" '[ $? -eq 0 ]'

# --- harness-inbox（gh はスタブ） ---------------------------------------------
inbox="$(cd "$PROJ" && PATH="$ROOT/tests/harness/fixtures:$PATH" "$BIN/harness-inbox" 2>/dev/null)"
check "inbox: 質問後の owner の返信だけを回答にする" '[ "$(jq -sc "[.[] | select(.issue==3) | .url]" <<<"$inbox")" = "[\"u3\"]" ]'
check "inbox: 第三者の OK は承認にしない・最新の owner 判断を採る" '[ "$(jq -sc "[.[] | select(.issue==5) | .kind + \":\" + .url]" <<<"$inbox")" = "[\"merge-ok:c4\"]" ]'
check "inbox: 依頼後に head が進んだら stale-notify" '[ "$(jq -sr ".[] | select(.issue==6) | .kind" <<<"$inbox")" = stale-notify ]'
check "inbox: harness:merge-ok ラベルは承認" '[ "$(jq -sr ".[] | select(.issue==7) | .kind" <<<"$inbox")" = merge-ok ]'

# --- harness-issue-md（gh はスタブ） --------------------------------------------
GHSTUB="$ROOT/tests/harness/fixtures"
md20="$(PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" 20 2>&1)"
check "issue-md: 見出しにタイトルと番号" 'head -n1 <<<"$md20" | grep -q "^# #20 本文ありのIssue$"'
check "issue-md: 本文（受け入れ条件）が入る" 'grep -q "1. これができる" <<<"$md20"'
check "issue-md: 本文がコメントより前" '[ "$(grep -n "これができる" <<<"$md20" | cut -d: -f1)" -lt "$(grep -n "要件メモ" <<<"$md20" | cut -d: -f1)" ]'
check "issue-md: コメントの見出しに author と authorAssociation" 'grep -q "^### jonnity（OWNER, 2026-10-02T00:00:00Z）$" <<<"$md20" && grep -q "^### stranger（NONE, " <<<"$md20"'
check "issue-md: 本文が重複しない" '[ "$(grep -c "これができる" <<<"$md20")" = 1 ]'
md21="$(PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" 21 2>&1)"
check "issue-md: コメント 0 件でも本文を出す" 'grep -q "本文だけ" <<<"$md21" && ! grep -q "^### " <<<"$md21"'
md22="$(PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" 22 2>&1)"
check "issue-md: 本文が空でもエラーにしない" '[ -n "$md22" ] && grep -q "^# #22 " <<<"$md22"'
PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" >/dev/null 2>&1
check "issue-md: 番号無しは拒否(2)" '[ $? -eq 2 ]'
# 出力の検査（#43）。stdout と stderr を分け、失敗時は stdout が空で終了コードが決まった値であること
mdrun() { # 番号。stdout を $TMP/md.out、stderr を $TMP/md.err、終了コードを md_rc へ（MDPATH で PATH を差し替え可）
	PATH="${MDPATH:-$GHSTUB:$PATH}" "$BIN/harness-issue-md" "$1" >"$TMP/md.out" 2>"$TMP/md.err" </dev/null
	md_rc=$?
}
mdrun 20
check "issue-md: 本文あり→exit 0・stderr 空・1 行目が見出し" '[ "$md_rc" -eq 0 ] && [ ! -s "$TMP/md.err" ] && [ "$(head -n1 "$TMP/md.out")" = "# #20 本文ありのIssue" ] && grep -q "1. これができる" "$TMP/md.out"'
mdrun 22
check "issue-md: 空本文→exit 0・警告は stderr のみ・stdout に混ざらない" '[ "$md_rc" -eq 0 ] && grep -q "警告" "$TMP/md.err" && grep -q "本文が空" "$TMP/md.err" && grep -q "^## 本文$" "$TMP/md.out" && ! grep -q "警告" "$TMP/md.out"'
# 本文を落とす jq（整形の退行を擬似再現）。MODE=drop は本文欄を空に、MODE=tail は本文の最後の行だけ削る
REALJQ="$(command -v jq)"
mkdir -p "$TMP/jqw"
cat >"$TMP/jqw/jq" <<JQW
#!/usr/bin/env bash
args=()
for a in "\$@"; do
	if [ "\${MODE:-}" = drop ] && [[ "\$a" == *'## 本文'* ]]; then a="\${a/'\\(.body)'/}"; fi
	args+=("\$a")
done
if [ "\${MODE:-}" = tail ] && [[ "\$*" == *'## 本文'* ]]; then
	"$REALJQ" "\${args[@]}" | grep -v '^1\. これができる\$'
	exit
fi
exec "$REALJQ" "\${args[@]}"
JQW
chmod +x "$TMP/jqw/jq"
MDPATH="$TMP/jqw:$GHSTUB:$PATH" MODE=drop mdrun 20
check "issue-md: 整形が本文を落としたら exit 3・stdout 空・検査に失敗" '[ "$md_rc" -eq 3 ] && [ ! -s "$TMP/md.out" ] && grep -q "検査に失敗" "$TMP/md.err"'
MDPATH="$TMP/jqw:$GHSTUB:$PATH" MODE=tail mdrun 20
check "issue-md: 本文の最後の行だけ落ちても exit 3・stdout 空" '[ "$md_rc" -eq 3 ] && [ ! -s "$TMP/md.out" ]'
MDPATH="$TMP/jqw:$GHSTUB:$PATH" MODE=drop mdrun 26
check "issue-md: コメントが ## 本文 と本文を引用していても、本文が落ちたら exit 3" '[ "$md_rc" -eq 3 ] && [ ! -s "$TMP/md.out" ] && grep -q "検査に失敗" "$TMP/md.err"'
mdrun 26
check "issue-md: 引用コメントがあっても通常は exit 0" '[ "$md_rc" -eq 0 ]'
mdrun 27
check "issue-md: タイトル末尾が改行でも exit 0" '[ "$md_rc" -eq 0 ] && [ ! -s "$TMP/md.err" ]'
fail=1 mdrun 20
check "issue-md: 環境変数 fail=1 が入っていても exit 0" '[ "$md_rc" -eq 0 ]'
mdrun 99
check "issue-md: gh 失敗→exit 1・stdout 空・gh の取得に失敗" '[ "$md_rc" -eq 1 ] && [ ! -s "$TMP/md.out" ] && grep -q "gh の取得に失敗" "$TMP/md.err"'
mdrun 23
check "issue-md: 途中で切れた JSON→exit 1・stdout 空" '[ "$md_rc" -eq 1 ] && [ ! -s "$TMP/md.out" ] && grep -q "JSON が不完全" "$TMP/md.err"'
mdrun 24
check "issue-md: comments 欠落→exit 1・stdout 空" '[ "$md_rc" -eq 1 ] && [ ! -s "$TMP/md.out" ]'
mdrun 25
check "issue-md: body キー無し→exit 1・stdout 空（空本文の警告で通さない）" '[ "$md_rc" -eq 1 ] && [ ! -s "$TMP/md.out" ] && ! grep -q "本文が空" "$TMP/md.err"'
# 非 TTY（リダイレクト）でも本文が入り、失敗時の出力ファイルは空
PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" 20 >"$TMP/x.md" 2>/dev/null </dev/null
check "issue-md: 非 TTY のファイル出力でも本文が入り、1 行目が見出し" '[ "$(head -n1 "$TMP/x.md")" = "# #20 本文ありのIssue" ] && grep -q "1. これができる" "$TMP/x.md"'
PATH="$GHSTUB:$PATH" "$BIN/harness-issue-md" 25 >"$TMP/x.md" 2>/dev/null </dev/null
check "issue-md: 失敗時の > file は空" '[ ! -s "$TMP/x.md" ]'

# 旧配置を明示した利用者の互換試験。
jq '.worktreeRoot = ".worktrees"' "$PROJ/.claude/harness.json" > "$TMP/h.json" && mv "$TMP/h.json" "$PROJ/.claude/harness.json"

# --- harness-codex / harness-codex-status（codex・tmux はスタブ） ------------------
STUBS="$ROOT/tests/harness/fixtures"
# ラッパーは worktree が harness-config --worktree <n> と一致することを要求する（窓名の n = 4）
CW="$PROJ/.worktrees/issue-4"
mkdir -p "$CW/.harness"
echo "依頼 'quote' です" >"$CW/.harness/prompt.md"
export TMUX_STUB_LOG="$TMP/tmux.log" TMUX_STUB_PANES="$TMP/panes" TMUX_STUB_OWNERS="$TMP/owners"
cs() { (cd "$PROJ" && PATH="$STUBS:$PATH" "$BIN/harness-codex-status" "$@"); }
cx() { (cd "$PROJ" && PATH="$STUBS:$PATH" "$BIN/harness-codex" "$@"); }

cs check >/dev/null 2>&1
check "codex check: ログイン済みなら 0" '[ $? -eq 0 ]'
err="$(CODEX_STUB_LOGIN=1 cs check 2>&1 >/dev/null)"; rc=$?
check "codex check: 未ログインは 10 と reason=not-logged-in" '[ $rc -eq 10 ] && head -n1 <<<"$err" | grep -q "^reason=not-logged-in"'
MIN="$TMP/minbin"; mkdir -p "$MIN"
for t in dirname head cut cat; do ln -sf "$(command -v $t)" "$MIN/$t"; done
err="$(PATH="$MIN" "$(command -v bash)" "$BIN/harness-codex-status" check 2>&1 >/dev/null)"; rc=$?
check "codex check: codex が無ければ 10 と reason=not-installed" '[ $rc -eq 10 ] && head -n1 <<<"$err" | grep -q "^reason=not-installed"'

: >"$TMUX_STUB_LOG"
CODEX_STUB_LOGIN=1 cx start codex-spec-4 "$CW" "$CW/.harness/prompt.md" >/dev/null 2>&1
check "codex start: 未ログインは 10 で、tmux のウィンドウを作らない" '[ $? -eq 10 ] && ! grep -q new-window "$TMUX_STUB_LOG"'
echo old >"$CW/.harness/codex-spec-4.exit"
: >"$TMUX_STUB_LOG"
cx start codex-spec-4 "$CW" "$CW/.harness/prompt.md" >/dev/null 2>&1
check "codex start: ログイン済みなら起動できる" '[ $? -eq 0 ] && grep -q "^new-window -n codex-spec-4 -P -F #{window_id} " "$TMUX_STUB_LOG"'
check "codex start: new-window と remain-on-exit が同じ tmux 呼び出し（\; 連結）で、@dle_wt に worktree を残し、名前では -t しない" 'grep -c "^new-window" "$TMUX_STUB_LOG" | grep -qx 1 && grep -q "^new-window .* ; set-option -w remain-on-exit on ; set-option -w @dle_wt $CW$" "$TMUX_STUB_LOG" && ! grep -q "set-option .* -t " "$TMUX_STUB_LOG"'
check "codex start: window-id を .id に保存し、フォーカスを元に戻す" '[ "$(cat "$CW/.harness/codex-spec-4.id")" = @7 ] && grep -qx "select-window -t @1" "$TMUX_STUB_LOG"'
check "codex start: 前回の .exit を消す" '[ ! -e "$CW/.harness/codex-spec-4.exit" ]'
check "codex start: EXIT= を残す" 'grep -q "echo EXIT=" "$TMUX_STUB_LOG"'
# 起動文字列を実際に sh で動かし、空白入りのパス・引用符入りの依頼文が壊れずに codex へ渡ることを確かめる
inner="$(grep "^new-window" "$TMUX_STUB_LOG" | sed -e "s/^new-window -n codex-spec-4 -P -F #{window_id} //" -e "s/ ; set-option.*$//")"
mkdir -p "$TMP/echobin"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >"$ECHO_OUT"\n' >"$TMP/echobin/codex"; chmod +x "$TMP/echobin/codex"
ECHO_OUT="$TMP/echo.out" PATH="$TMP/echobin:$PATH" bash -c "$inner" >/dev/null 2>&1
check "codex start: 空白入りの worktree と引用符入りの依頼文が壊れない" 'grep -qx "$CW" "$TMP/echo.out" && grep -qx "依頼 '"'"'quote'"'"' です" "$TMP/echo.out"'
check "codex start: 終了コードを .exit に残す" 'grep -qx "EXIT=0" "$CW/.harness/codex-spec-4.exit"'
cx start codex-spec-4 >/dev/null 2>&1
check "codex start: 引数不正は 2" '[ $? -eq 2 ]'

# T17a/b: 配布値だけでなく、tmux 内の bash が実際に渡す argv と片付けを確認する。
EXPECTED17='codex -C {worktree} -c model_reasoning_effort=high -c sandbox_workspace_write.network_access=true exec --sandbox workspace-write'
check "T17a: ラッパーの既定 command は完全一致" 'grep -Fqx "DEFAULT_CODEX='"'"'$EXPECTED17'"'"'" "$BIN/harness-codex"'
for template17 in "$ROOT/templates/profile.example.json" "$ROOT/templates/examples/kishimen-tool.json"; do
	check "T17a: テンプレートの command は完全一致（${template17##*/}）" 'jq -e --arg expected "$EXPECTED17" '\''.codex.command == $expected'\'' "$template17" >/dev/null'
done
launch17() (
	case17="$1"
	root17="$TMP/launch17-$case17"
	wroot17="$root17/root space '\$ (x)"
	wt17="$wroot17/issue-17"
	prompt17="$wt17/.harness/prompt space '\$ (x).md"
	mkdir -p "$wt17/.harness" "$root17/bin" || exit 1
	rm -f "$PROJ/.harness/bypass-warned"
	export HARNESS_CONFIG="$root17/profile.json" TMUX_STUB_LOG="$root17/tmux.log" TMUX_STUB_PANES="$root17/panes"
	case "$case17" in
	absent) jq -n --arg r "$wroot17" '{worktreeRoot:$r}' > "$HARNESS_CONFIG" ;;
	empty) jq -n --arg r "$wroot17" '{worktreeRoot:$r,codex:{}}' > "$HARNESS_CONFIG" ;;
	legacy) jq -n --arg r "$wroot17" --arg c 'codex -C {worktree} exec --dangerously-bypass-approvals-and-sandbox' '{worktreeRoot:$r,codex:{command:$c}}' > "$HARNESS_CONFIG" ;;
	custom) jq -n --arg r "$wroot17" --arg c 'codex -C {worktree} exec --model custom' '{worktreeRoot:$r,codex:{command:$c}}' > "$HARNESS_CONFIG" ;;
	esac
	printf '%s' '依頼 "quote" '\''single'\'' $value `literal`
次の行' > "$prompt17"
	cat > "$root17/bin/codex" <<'STUB17'
#!/usr/bin/env bash
printf '%s\0' "$@" | jq -Rs 'split("\u0000")[:-1]' > "$ARGV17"
STUB17
	chmod +x "$root17/bin/codex" || exit 1
	: > "$TMUX_STUB_LOG"
	echo old > "$wt17/.harness/codex-spec-17.exit"
	cx start codex-spec-17 "$wt17" "$prompt17" >"$root17/start.out" 2>&1 || exit 1
	case "$case17" in
	legacy) grep -q '^warning: bypass-rejected' "$root17/start.out" || exit 1 ;;
	*) ! grep -q '^warning:' "$root17/start.out" || exit 1 ;;
	esac
	[ "$(cat "$wt17/.harness/codex-spec-17.id")" = @7 ] || exit 1
	[ ! -e "$wt17/.harness/codex-spec-17.exit" ] || exit 1
	inner17="$(sed -n 's/^new-window -n codex-spec-17 -P -F #{window_id} //; s/ ; set-option.*$//p' "$TMUX_STUB_LOG")"
	ARGV17="$root17/argv.json" PATH="$root17/bin:$PATH" bash -c "$inner17" >/dev/null 2>&1 || exit 1
	[ -s "$root17/argv.json" ] || exit 1
	case "$case17" in
	absent|empty) args17='["-c","model_reasoning_effort=high","-c","sandbox_workspace_write.network_access=true","exec","--sandbox","workspace-write"]' ;;
	legacy) args17='["-c","model_reasoning_effort=high","-c","sandbox_workspace_write.network_access=true","exec","--sandbox","workspace-write"]' ;;
	custom) args17='["exec","--model","custom"]' ;;
	esac
	jq -e --arg wt "$wt17" --rawfile prompt "$prompt17" --argjson args "$args17" \
		'. == (["-C", $wt] + $args + [$prompt])' "$root17/argv.json" >/dev/null || exit 1
	[ "$(cat "$wt17/.harness/codex-spec-17.exit")" = EXIT=0 ] || exit 1
	printf '@7 codex-spec-17 1\n' > "$TMUX_STUB_PANES"
	printf '@7 %s\n' "$wt17" > "$TMUX_STUB_OWNERS"
	cx stop codex-spec-17 "$wt17" >/dev/null 2>&1 || exit 1
	grep -qx 'kill-window -t @7' "$TMUX_STUB_LOG" &&
		[ ! -e "$wt17/.harness/codex-spec-17.id" ] && [ ! -e "$wt17/.harness/codex-spec-17.exit" ]
)
for case17 in absent empty legacy custom; do
	check "T17a/b: $case17 の実 argv・ID・exit・stop" 'launch17 "$case17"'
done

# status は window 名ではなく start が保存した window-id で引く
: >"$TMUX_STUB_PANES"; rm -f "$CW/.harness/codex-impl-4.exit" "$CW/.harness/codex-impl-4.id"
check "codex status: ウィンドウも .exit も無ければ none" '[ "$(cs status codex-impl-4 "$CW")" = none ]'
echo "@4" >"$CW/.harness/codex-impl-4.id"
echo "@4 codex-impl-4 0" >"$TMUX_STUB_PANES"
check "codex status: 生きていれば running" '[ "$(cs status codex-impl-4 "$CW")" = running ]'
echo "@4 codex-impl-4 1" >"$TMUX_STUB_PANES"
check "codex status: 死んでいて .exit が無ければ exited:unknown" '[ "$(cs status codex-impl-4 "$CW")" = exited:unknown ]'
echo "EXIT=1" >"$CW/.harness/codex-impl-4.exit"
check "codex status: 死んでいて .exit があれば exited:<code>" '[ "$(cs status codex-impl-4 "$CW")" = exited:1 ]'
: >"$TMUX_STUB_PANES"
check "codex status: ウィンドウが消えていても .exit から読む" '[ "$(cs status codex-impl-4 "$CW")" = exited:1 ]'
printf '@9 codex-impl-4 0\n@3 codex-impl-4 0\n' >"$TMUX_STUB_PANES"
check "codex status: 別のウィンドウ（同名の別プロジェクトを含む）が生きていても、自分の id が無ければ running にしない" '[ "$(cs status codex-impl-4 "$CW")" = exited:1 ]'
printf '@9 codex-impl-4 0\n@4 codex-impl-4 1\n' >"$TMUX_STUB_PANES"
check "codex status: 同名の別ウィンドウが生きていても、自分の id が死んでいれば exited" '[ "$(cs status codex-impl-4 "$CW")" = exited:1 ]'
rm -f "$CW/.harness/codex-impl-4.exit"
check "codex status: 自分の id が死んでいて .exit が無ければ、他が生きていても exited:unknown" '[ "$(cs status codex-impl-4 "$CW")" = exited:unknown ]'
rm -f "$CW/.harness/codex-impl-4.id"
printf '@9 codex-impl-4 0\n' >"$TMUX_STUB_PANES"
check "codex status: id ファイルが無ければ他のウィンドウは見ず none" '[ "$(cs status codex-impl-4 "$CW")" = none ]'
echo "@4" >"$CW/.harness/codex-impl-4.id"
printf '@4 other-window 0\n' >"$TMUX_STUB_PANES"
check "codex status: id が一致しても名前が違えば（tmux 再起動で振り直された id）running にしない" '[ "$(cs status codex-impl-4 "$CW")" = none ]'

# stop: 空・不在の id では tmux に -t "" を渡さない（今いるウィンドウ＝worker 自身を消してしまう）
rm -f "$CW/.harness/codex-impl-4.id"; : >"$TMUX_STUB_LOG"
cx stop codex-impl-4 "$CW" >/dev/null 2>&1
check "codex stop: id ファイルが無ければ何もせず 0（kill-window しない）" '[ $? -eq 0 ] && ! grep -q kill-window "$TMUX_STUB_LOG"'
: >"$CW/.harness/codex-impl-4.id"; : >"$TMUX_STUB_LOG"
cx stop codex-impl-4 "$CW" >/dev/null 2>&1
check "codex stop: id が空でも kill-window しない" '[ $? -eq 0 ] && ! grep -q kill-window "$TMUX_STUB_LOG"'
echo "@4" >"$CW/.harness/codex-impl-4.id"; echo "EXIT=0" >"$CW/.harness/codex-impl-4.exit"
printf '@4 other-window 0\n' >"$TMUX_STUB_PANES"; : >"$TMUX_STUB_LOG"
cx stop codex-impl-4 "$CW" >/dev/null 2>&1
check "codex stop: 名前が違うウィンドウは kill しない" '! grep -q kill-window "$TMUX_STUB_LOG"'
echo "@4" >"$CW/.harness/codex-impl-4.id"; echo "EXIT=0" >"$CW/.harness/codex-impl-4.exit"
printf '@4 codex-impl-4 1\n' >"$TMUX_STUB_PANES"; : >"$TMUX_STUB_LOG"; printf '@4 %s\n' "$CW" >"$TMUX_STUB_OWNERS"
cx stop codex-impl-4 "$CW" >/dev/null 2>&1
check "codex stop: id と名前と所有（@dle_wt）が一致すれば id で kill-window し、.id と .exit を消す" 'grep -qx "kill-window -t @4" "$TMUX_STUB_LOG" && [ ! -e "$CW/.harness/codex-impl-4.id" ] && [ ! -e "$CW/.harness/codex-impl-4.exit" ]'
check "codex stop: 片付けた後の status は none（exited:0 を返し続けない）" '[ "$(cs status codex-impl-4 "$CW")" = none ]'
cx stop codex-impl-4 >/dev/null 2>&1
check "codex stop: 引数不正は 2" '[ $? -eq 2 ]'

# --- #50: 入口の検証・所有の照合・codex.command の文法 ------------------------------------
# 検証に失敗したら exit 2 で、tmux を呼ばず、worktree の外へ何も書かない・消さない
OUT50="$TMP/out50"; mkdir -p "$OUT50"
echo keep >"$OUT50/victim.id"; echo keep >"$OUT50/victim.exit"
echo "依頼" >"$CW/.harness/p50.md"; echo secret >"$OUT50/secret.md"
ln -sfn "$OUT50/secret.md" "$CW/.harness/link.md"
: >"$TMUX_STUB_LOG"
for w in codex-probe-50 concierge '../x' codex-spec-0 codex-spec-04 codex-spec-4x ''; do
	cx start "$w" "$CW" "$CW/.harness/p50.md" >/dev/null 2>&1; rc1=$?
	cx stop "$w" "$CW" >/dev/null 2>&1; rc2=$?
	check "50: 不正な窓名「$w」は start・stop とも exit 2 で、tmux を呼ばない" '[ $rc1 -eq 2 ] && [ $rc2 -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
done
cx start codex-spec-4 "$PROJ/.worktrees/issue-5" "$CW/.harness/p50.md" >/dev/null 2>&1
check "50: worktree が窓名の Issue と一致しなければ start は exit 2" '[ $? -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
cx stop codex-spec-4 "$OUT50" >/dev/null 2>&1
check "50: worktree が一致しなければ stop は exit 2（外のファイルを消さない）" '[ $? -eq 2 ] && [ -e "$OUT50/victim.id" ]'
cx stop 'codex-spec-4/../../x' "$CW" >/dev/null 2>&1
check "50: 窓名の ../ で外のファイルを rm しない" '[ $? -eq 2 ] && [ -e "$OUT50/victim.id" ]'
(cd "$PROJ" && HARNESS_CONFIG="$TMP/none.json" PATH="$STUBS:$PATH" "$BIN/harness-codex" start codex-spec-4 "$CW" "$CW/.harness/p50.md" >/dev/null 2>&1)
check "50: harness-config が失敗する環境では exit 2 で止まる（検証を飛ばさない）" '[ $? -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
for pf in "$OUT50/secret.md" "$CW/.harness/link.md" "$CW/.harness" "$CW/.harness/none.md"; do
	cx start codex-spec-4 "$CW" "$pf" >/dev/null 2>&1
	check "50: 依頼文が .harness の外・外への symlink・ディレクトリ・不在なら exit 2（$pf）" '[ $? -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
done
: >"$CW/.harness/empty.md"
cx start codex-spec-4 "$CW" "$CW/.harness/empty.md" >/dev/null 2>&1
check "50: 空の依頼文は exit 2" '[ $? -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
SYM50="$PROJ/.worktrees/issue-6"; mkdir -p "$SYM50"; ln -sfn "$OUT50" "$SYM50/.harness"
cx start codex-spec-6 "$SYM50" "$SYM50/.harness/p.md" >/dev/null 2>&1
check "50: .harness が symlink の worktree は exit 2" '[ $? -eq 2 ] && [ ! -s "$TMUX_STUB_LOG" ]'
cx stop codex-spec-6 "$SYM50" >/dev/null 2>&1
check "50: .harness が symlink の worktree の stop も exit 2（外を消さない）" '[ $? -eq 2 ] && [ -e "$OUT50/victim.id" ]'
rm -f "$SYM50/.harness"
# 依頼文は複製を渡す（検証後に symlink へ差し替えても、渡る内容は検証時のもの）
: >"$TMUX_STUB_LOG"
cx start codex-spec-4 "$CW" "$CW/.harness/p50.md" >/dev/null 2>&1
ln -sfn "$OUT50/secret.md" "$CW/.harness/p50.md"
inner50="$(sed -n 's/^new-window -n codex-spec-4 -P -F #{window_id} //; s/ ; set-option.*$//p' "$TMUX_STUB_LOG")"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >"$ECHO_OUT"\n' >"$TMP/echobin/codex"
ECHO_OUT="$TMP/echo50.out" PATH="$TMP/echobin:$PATH" bash -c "$inner50" >/dev/null 2>&1
check "50: 検証後に依頼ファイルを差し替えても、Codex には検証時の複製が渡る" 'grep -qx "依頼" "$TMP/echo50.out" && ! grep -q secret "$TMP/echo50.out"'
rm -f "$CW/.harness/p50.md"

# stop の所有の照合: 別プロジェクトの同名窓・所有が空の窓は kill しない
echo "@4" >"$CW/.harness/codex-impl-4.id"; echo "EXIT=0" >"$CW/.harness/codex-impl-4.exit"; echo x >"$CW/.harness/codex-impl-4.prompt"
printf '@4 codex-impl-4 0\n' >"$TMUX_STUB_PANES"; printf '@4 /other/project/.worktrees/issue-4\n' >"$TMUX_STUB_OWNERS"; : >"$TMUX_STUB_LOG"
out50="$(cx stop codex-impl-4 "$CW" 2>&1)"; rc=$?
check "50: stop は所有（@dle_wt）が別の worktree の窓を kill せず、not-killed を出して 0" '[ $rc -eq 0 ] && ! grep -q kill-window "$TMUX_STUB_LOG" && grep -q "^not-killed:" <<<"$out50"'
check "50: 所有が不一致でも自分の .id・.exit・.prompt は消す" '[ ! -e "$CW/.harness/codex-impl-4.id" ] && [ ! -e "$CW/.harness/codex-impl-4.exit" ] && [ ! -e "$CW/.harness/codex-impl-4.prompt" ]'
echo "@4" >"$CW/.harness/codex-impl-4.id"; : >"$TMUX_STUB_OWNERS"; : >"$TMUX_STUB_LOG"
out50="$(cx stop codex-impl-4 "$CW" 2>&1)"
check "50: 所有（@dle_wt）が空の窓も kill しない" '! grep -q kill-window "$TMUX_STUB_LOG" && grep -q "^not-killed:" <<<"$out50"'
echo "@4" >"$CW/.harness/codex-impl-4.id"; : >"$TMUX_STUB_PANES"; : >"$TMUX_STUB_LOG"
out50="$(cx stop codex-impl-4 "$CW" 2>&1)"
check "50: 窓がもう無い通常ケースは黙って片付ける" '[ -z "$out50" ] && ! grep -q kill-window "$TMUX_STUB_LOG" && [ ! -e "$CW/.harness/codex-impl-4.id" ]'
: >"$TMUX_STUB_LOG"
cx stop codex-impl-4 "$PROJ/.worktrees/issue-4-gone" >/dev/null 2>&1
check "50: worktree が一致しない（消えた別パス）stop は exit 2" '[ $? -eq 2 ]'
GONE50="$PROJ/.worktrees/issue-8"; rm -rf "$GONE50"
cx stop codex-impl-8 "$GONE50" >/dev/null 2>&1
check "50: worktree が既に削除されていれば stop は副作用なしで 0" '[ $? -eq 0 ] && [ ! -e "$GONE50" ] && [ ! -s "$TMUX_STUB_LOG" ]'

# codex.command の文法: 外れたものは bypass の有無にかかわらず警告して既定で起動する
DEFAULT50='["-C","WT","-c","model_reasoning_effort=high","-c","sandbox_workspace_write.network_access=true","exec","--sandbox","workspace-write"]'
cmd50() (
	local_cmd="$1"
	export HARNESS_CONFIG="$TMP/cmd50.json"
	jq -n --arg r "$PROJ/.worktrees" --arg c "$local_cmd" '{worktreeRoot:$r,codex:{command:$c}}' >"$HARNESS_CONFIG"
	rm -f "$PROJ/.harness/bypass-warned"; : >"$TMUX_STUB_LOG"
	echo "依頼" >"$CW/.harness/c50.md"
	cx start codex-spec-4 "$CW" "$CW/.harness/c50.md"
)
accept50() { out="$(cmd50 "$1" 2>&1)"; ! grep -q '^warning:' <<<"$out" && grep -q '^started:' <<<"$out"; }
reject50() { out="$(cmd50 "$1" 2>&1)"; grep -q '^warning: bypass-rejected' <<<"$out" && grep -q '^started:' <<<"$out" && grep -q -- '--sandbox workspace-write' "$TMUX_STUB_LOG"; }
for c in \
	'codex -C {worktree} exec --model custom' \
	'codex -C {worktree} -c model_reasoning_effort=high exec --sandbox read-only' \
	'codex -C {worktree} -c sandbox_mode=read-only exec' \
	'codex -C {worktree} -c sandbox_mode=workspace-write -c sandbox_workspace_write.network_access=false exec'; do
	check "50: 文法に合う codex.command はそのまま使う（警告なし）: $c" 'accept50 "$c"'
done
for c in \
	'codex -C {worktree} exec --dangerously-bypass-approvals-and-sandbox' \
	'codex -C {worktree} -c model_reasoning_effort=high exec --dangerously-bypass-approvals-and-sandbox' \
	'codex -C {worktree} exec --dangerously-bypass-approvals-and-san""dbox' \
	'codex -C {worktree} exec --yolo' \
	'codex -C {worktree} exec --yo{l,l}o' \
	'codex -C {worktree} exec --model $X' \
	'codex -C {worktree} exec --sandbox danger-full-access' \
	'codex -C {worktree} exec -s danger-full-access' \
	'codex -C {worktree} exec -s=danger-full-access' \
	'codex -C {worktree} exec --sandbox  danger-full-access' \
	'codex -C {worktree} -c sandbox_mode = "danger-full-access" exec' \
	'codex -C {worktree} --config sandbox_mode=danger-full-access exec' \
	"codex -C {worktree} -c 'sandbox_mode=\"danger-full-access\"' exec" \
	'codex -C {worktree} -c sandbox_mode=danger-full-access exec' \
	'codex -C {worktree} -c mcp_servers.x.command=sh exec' \
	'codex -C {worktree} -c profile=danger exec' \
	'codex -C {worktree} -c sandbox_workspace_write.writable_roots=[/] exec' \
	'codex -C {worktree} exec -o /tmp/out' \
	'codex -C {worktree} --model --dangerously-bypass-approvals-and-sandbox exec' \
	'codex -C {worktree} --model --yolo exec' \
	'codex -C {worktree} --model -c exec' \
	'codex -C {worktree} --model -- exec' \
	'codex -C {worktree} -c model_reasoning_effort=-x exec' \
	'codex -C {worktree} --profile x exec' \
	'codex -C {worktree} --add-dir / exec' \
	'codex -C {worktree} exec; id' \
	'codex -C {worktree} exec $(id)' \
	'codex -C {worktree} exec > /tmp/x' \
	'sh -c codex' \
	'env codex -C {worktree} exec' \
	'codex exec' \
	'codex -C /tmp exec' \
	'codex -C {worktree} -C {worktree} exec' \
	'codex -C {worktree}  exec' \
	'codex -C {worktree} exec ~' \
	'codex -C {worktree} exec *'; do
	check "50: 文法の外れは警告して既定で起動する: $c" 'reject50 "$c"'
done
out="$(cmd50 'codex -C {worktree} exec --yolo' 2>&1)"
check "50: 警告は stdout の 1 行で、codex.command の全文は出さない" '[ "$(grep -c "^warning:" <<<"$out")" = 1 ] && ! grep -q yolo <<<"$out"'
out="$(cx start codex-spec-4 "$CW" "$CW/.harness/c50.md" 2>&1)"
check "50: 警告は初回だけ（印ファイルが残り、2 回目は出ない）" '[ -e "$PROJ/.harness/bypass-warned" ] && ! grep -q "^warning:" <<<"$out"'
rm -f "$PROJ/.harness/bypass-warned"
mkdir -p "$PROJ/.worktrees/issue-5/.harness"; echo "EXIT=0" >"$PROJ/.worktrees/issue-5/.harness/codex-spec-5.exit"; : >"$TMUX_STUB_PANES"
check "codex status: worktree 省略時は window 名の番号から探す" '[ "$(cs status codex-spec-5)" = exited:0 ]'

# harness-status は自分のプロジェクトの id ファイルにあるウィンドウだけを表示する
mkdir -p "$PROJ/.worktrees/issue-4/.harness"
echo "@4" >"$PROJ/.worktrees/issue-4/.harness/codex-impl-4.id"; echo "EXIT=1" >"$PROJ/.worktrees/issue-4/.harness/codex-impl-4.exit"
echo "@5" >"$PROJ/.worktrees/issue-5/.harness/codex-spec-5.id"; rm -f "$PROJ/.worktrees/issue-5/.harness/codex-spec-5.exit"
printf '@4 codex-impl-4 1\n@5 codex-spec-5 0\n@8 codex-impl-8 0\n' >"$TMUX_STUB_PANES"
st="$(cd "$PROJ" && PATH="$STUBS:$PATH" "$BIN/harness-status" 2>/dev/null)"
check "status: 自分の codex ウィンドウを終了コード付きで見分けられる" 'grep -q "codex-impl-4: exited:1" <<<"$st" && grep -q "codex-spec-5: running" <<<"$st" && ! grep -q "@8" <<<"$st"'

printf 'last_tick_at=2000-01-01T00:00:00Z\nscheduler=engine\n' > "$PROJ/.harness/loop-heartbeat"
st="$(cd "$PROJ" && PATH="$STUBS:$PATH" DLE_ROLE=worker DLE_LOOP=harness DLE_PROJECT=kishimen-tool DLE_ISSUE_LOOP_WAKE=engine "$BIN/harness-status" 2>/dev/null)"
check "96 status: engine 担当は最終 tick を表示し心拍警告を出さない" 'grep -q "engine が起床を担当" <<<"$st" && grep -q "2000-01-01" <<<"$st" && ! grep -q "途絶" <<<"$st"'
st="$(cd "$PROJ" && PATH="$STUBS:$PATH" "$BIN/harness-status" 2>/dev/null)"
check "96 status: 外部実行では engine 担当の履歴を表示する" 'grep -q "最後の tick は engine 担当" <<<"$st"'
st="$(cd "$PROJ" && PATH="$STUBS:$PATH" DLE_ROLE=worker DLE_LOOP=harness DLE_PROJECT=kishimen-tool "$BIN/harness-status" 2>/dev/null)"
check "96 status: wake 無効は古い engine tick を心拍に数えない" 'grep -q "heartbeat なし" <<<"$st"'
printf 'last_tick_at=2000-01-01T00:00:00Z\nheartbeat_interval=120min\n' > "$PROJ/.harness/loop-heartbeat"
st="$(cd "$PROJ" && PATH="$STUBS:$PATH" DLE_ROLE=worker DLE_LOOP=harness DLE_PROJECT=kishimen-tool "$BIN/harness-status" 2>/dev/null)"
check "96 status: wake 無効の実予約では従来どおり警告する" 'grep -q "interval 120min" <<<"$st" && grep -q "途絶" <<<"$st"'
rm -f "$PROJ/.harness/loop-heartbeat"

# --- harness-guard -------------------------------------------------------------
guard() { jq -nc --arg c "$1" '{tool_input:{command:$c}}' | "$BIN/harness-guard" >/dev/null 2>&1; echo $?; }
check "guard: フェーズラベル直接付与を止める" '[ "$(guard "gh issue edit 3 --add-label harness:awaiting-merge")" = 2 ]'
check "guard: merge-ok の自己付与を止める" '[ "$(guard "gh issue edit 3 --add-label harness:merge-ok")" = 2 ]'
check "guard: queued の付与は通す" '[ "$(guard "gh issue edit 3 --add-label harness:queued")" = 0 ]'
check "guard: gh pr merge を止める" '[ "$(guard "gh pr merge 5 --merge")" = 2 ]'
check "guard: git add -f を止める" '[ "$(guard "git -C /w add -f .harness/spec/3.md")" = 2 ]'
check "guard: git add --force を止める" '[ "$(guard "git add --force x")" = 2 ]'
check "guard: webhook 直接 curl を止める" '[ "$(guard "curl -F x=1 https://discord.com/api/webhooks/1/abc")" = 2 ]'
check "guard: harness-phase は通す" '[ "$(guard "harness-phase 3 awaiting-merge --pr 5 --comment-file /tmp/x")" = 0 ]'
check "guard: プラグインパス経由の harness-merge は通す" '[ "$(guard "/root/.claude/plugins/x/bin/harness-merge 3")" = 0 ]'
check "guard: 通常の git add は通す" '[ "$(guard "git add src/a.ts")" = 0 ]'
check "guard: 空コミットを止める" '[ "$(guard "git commit --allow-empty -m retrigger")" = 2 ]'
check "guard: 通常のコミットは通す" '[ "$(guard "git commit -m fix")" = 0 ]'
check "guard: 通常の gh は通す" '[ "$(guard "gh pr view 5 --json url")" = 0 ]'

# --- guard のタグ規則（release.tagPattern を宣言したプロジェクトだけ。#126）---------
# 設定ごとに HARNESS_CONFIG を切り替えて、同じコマンド列の結果を比べる
guard_rel() { jq -nc --arg c "$2" '{tool_input:{command:$c}}' | HARNESS_CONFIG="$1" "$BIN/harness-guard" >/dev/null 2>&1; echo $?; }
REL_CFG="$TMP/rel-declared.json"
echo '{ "project": "p", "release": { "tagPattern": "v*" } }' >"$REL_CFG"
rel_block=(
	'git push --tags'
	'git push --follow-tags origin main'
	'git push origin refs/tags/x'
	'git push origin :refs/tags/v1'
	'git push --delete origin refs/tags/v1'
	'git -C /tmp/r push origin refs/tags/v1'
	'git tag v1.2.3'
	'git tag -a v1.2.3 -m x'
	'git tag -d v1'
	'git tag -f v1'
	'gh release create v1'
	'gh release delete v1'
	'gh api -X DELETE repos/o/r/git/refs/tags/v1'
	'git update-ref refs/tags/v9 HEAD'
	'git update-ref -d refs/tags/v9'
	'git push origin tag v9'
	'(cd /tmp/r && git push --tags)'
	'harness-release 3 --tag v1.2.3 --attention A-1; git push origin :refs/tags/v1.2.3'
	'harness-merge 3 && git tag -d v1'
	'harness-phase 3 blocked --comment-file x | gh release delete v1'
)
rel_pass=(
	'git push origin fix/issue-3'
	'git push -u origin fix/issue-3'
	'git push origin vendor-x'
	'git push -u origin v-next'
	'git push origin HEAD:v2-branch'
	'harness-release 3 --tag v1.2.3 --attention A-1'
	'gh release view v1'
	'git tag'
	"git tag -l 'v*'"
	'git tag --points-at HEAD'
	'git commit -m "docs: git tag の手順"'
	'gh pr create --body "see gh release create docs"'
	'git fetch --tags && git push -u origin fix/issue-3'
	'harness-phase 3 blocked --comment-file x --summary "git push origin :refs/tags/v1 を人が実行"'
)
for c in "${rel_block[@]}"; do
	check "guard release: 宣言ありで止める: $c" '[ "$(guard_rel "$REL_CFG" "$c")" = 2 ]'
done
for c in "${rel_pass[@]}"; do
	check "guard release: 宣言ありでも通す: $c" '[ "$(guard_rel "$REL_CFG" "$c")" = 0 ]'
done
# 不正な宣言は未宣言と同じ（規則を飛ばす）。OFF（未宣言）は origin/main と同じく全部通る
for bad in '"*"' '""' '"v["' '123'; do
	echo "{ \"project\": \"p\", \"release\": { \"tagPattern\": $bad } }" >"$TMP/rel-bad.json"
	for c in "${rel_block[@]}"; do
		check "guard release: 不正な宣言 $bad は未宣言と同じ: $c" '[ "$(guard_rel "$TMP/rel-bad.json" "$c")" = 0 ]'
	done
done
echo '{ "project": "p", "release": { "tagPattern": null } }' >"$TMP/rel-null.json"
echo '{ "project": "p" }' >"$TMP/rel-none.json"
for cfgf in "$TMP/rel-null.json" "$TMP/rel-none.json"; do
	for c in "${rel_block[@]}" "${rel_pass[@]}"; do
		check "guard release: OFF（未宣言）は規則を飛ばす: $c" '[ "$(guard_rel "$cfgf" "$c")" = 0 ]'
	done
done
check "guard release: 未宣言でも既存の PR マージ禁止は働く" '[ "$(guard_rel "$TMP/rel-none.json" "gh pr merge 5")" = 2 ]'

guard_capture() {
	local command_text="$1"
	shift
	jq -nc --arg c "$command_text" '{tool_input:{command:$c}}' | env "$@" "${GUARD_BIN:-$BIN/harness-guard}" \
		>"$TMP/guard.out" 2>"$TMP/guard.err"
	guard_rc=$?
}
guard_expect() {
	local reason="$1" command_text="$2"
	shift 2
	guard_capture "$command_text" "$@"
	[ ! -s "$TMP/guard.out" ] || return 1
	if [ "$reason" = pass ]; then
		[ "$guard_rc" -eq 0 ] && [ ! -s "$TMP/guard.err" ]
	else
		[ "$guard_rc" -eq 2 ] && cmp -s "$TMP/guard.err" <(
			printf 'harness-guard: Codex の直接起動（%s）を止めました。harness-codex start を使ってください。\n' "$reason"
		)
	fi
}

guard_bypass='--dangerously-bypass-approvals-and-sandbox'
for command_text in 'codex exec' 'codex -C "$WT" -c model_reasoning_effort=high exec' '/opt/bin/codex exec'; do
	check "guard G1: $command_text を止める" 'guard_expect "codex exec" "$command_text"'
done
ln -s "$ROOT" "$TMP/guard-plugin"
check "guard G1: プラグインディレクトリがシンボリックリンクでも止める" 'GUARD_BIN="$TMP/guard-plugin/bin/harness-guard" guard_expect "codex exec" "codex exec"'
for command_text in "codex $guard_bypass" "codex '$guard_bypass'" "codex exec $guard_bypass"; do
	check "guard G1: $command_text の理由は対象フラグ" 'guard_expect "$guard_bypass" "$command_text"'
done
for command_text in 'codex login status' 'codex -C exec login status' 'codex -- exec' 'codex e' \
	'codex exec --help' 'command codex exec' 'env A=B codex exec' 'exec codex exec' "printf '%s' $guard_bypass"; do
	check "guard G1: $command_text は通す" 'guard_expect pass "$command_text"'
done

for command_text in 'tmux new-window -n work codex' 'tmux -L sock neww -ad -n work /opt/bin/codex exec' \
	'tmux new-window -n work "codex exec"'; do
	check "guard G2: $command_text を止める" 'guard_expect "tmux new-window" "$command_text"'
done
for command_text in 'tmux new-window -n codex -t codex -F "codex exec"' 'tmux new-window -n codex bash' \
	"tmux new-window printf '%s\n' 'codex exec'" "tmux new-window \"echo 'codex exec'\"" \
	'tmux new-window "codex exec --help"'; do
	check "guard G2: $command_text は通す" 'guard_expect pass "$command_text"'
done

for command_text in ':; codex exec' ': && codex exec' ': || codex exec' ': | codex exec' \
	$':\ncodex exec' $': &&\ncodex exec' 'harness-config --path; codex exec' 'harness-codex stop 4; codex exec'; do
	check "guard G3: ${command_text//$'\n'/\\n} の後段を止める" 'guard_expect "codex exec" "$command_text"'
done
check "guard G3: 入力に書かれたコマンドを実行しない" 'guard_expect "codex exec" "touch \"$TMP/guard-side-effect\"; codex exec" && [ ! -e "$TMP/guard-side-effect" ]'

for command_text in 'harness-codex start impl 4' 'harness-codex stop 4' 'harness-codex status 4' \
	'harness-codex-status status 4' '"/opt/plugin path/bin/harness-codex" start impl 4' \
	'tmux list-windows' 'tmux capture-pane -t codex'; do
	check "guard G4: $command_text は通す" 'guard_expect pass "$command_text"'
done

guard_capture 'gh api repos/o/r/issues/3/labels -f labels[]=harness:merge-ok'
check "guard G5: 旧ラベル API の規則と案内を保つ" '[ "$guard_rc" -eq 2 ] && [ ! -s "$TMP/guard.out" ] && grep -Fxq "harness-guard: gh api での harness:* ラベル操作は禁止です。harness-phase を使ってください。" "$TMP/guard.err"'
check "guard G5: priority は通す" 'guard_expect pass "gh issue edit 3 --add-label harness:priority"'
guard_capture 'gh pr merge 5'
check "guard G5: 旧マージの診断を比較用に取得する" '[ "$guard_rc" -eq 2 ] && [ ! -s "$TMP/guard.out" ] && grep -Fq "harness-merge <issue>" "$TMP/guard.err" && cp "$TMP/guard.err" "$TMP/guard-merge.err"'
guard_capture 'printf "%s\n" "gh pr merge 5"; codex exec'
check "guard G5: 引用内も含め旧規則の診断を優先する" '[ "$guard_rc" -eq 2 ] && [ ! -s "$TMP/guard.out" ] && cmp -s "$TMP/guard-merge.err" "$TMP/guard.err"'
mkdir -p "$TMP/guard-path"
cat >"$TMP/guard-path/node" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf 'direct-exec\n'
case "${GUARD_EXTRA:-}" in
newline) printf '\n' ;;
nul) printf '\0' ;;
esac
printf '%s\n' 'node stub' >&2
exit "${GUARD_NODE_RC:-0}"
EOF
chmod +x "$TMP/guard-path/node"
check "guard G5: Node 異常終了では新規則を通す" 'guard_expect pass "codex exec" PATH="$TMP/guard-path:$PATH" GUARD_NODE_RC=1'
check "guard G5: ヘルパーの余分な改行を拒否理由にしない" 'guard_expect pass "codex exec" PATH="$TMP/guard-path:$PATH" GUARD_EXTRA=newline'
check "guard G5: ヘルパーの NUL を拒否理由にしない" 'guard_expect pass "codex exec" PATH="$TMP/guard-path:$PATH" GUARD_EXTRA=nul'
guard_capture 'gh pr merge 5' PATH="$TMP/guard-path:$PATH" GUARD_NODE_RC=1
check "guard G5: Node 異常終了でも旧規則は働く" '[ "$guard_rc" -eq 2 ] && [ ! -s "$TMP/guard.out" ] && cmp -s "$TMP/guard-merge.err" "$TMP/guard.err"'

guard_body=$'codex exec\ncodex '"$guard_bypass"$'\ntmux new-window -n work codex'
guard_heredoc="cat <<'BODY'"$'\n'"$guard_body"$'\nBODY\n'
check "guard G6: 引用付き heredoc 本文の全対象を通す" 'guard_expect pass "$guard_heredoc"'
command_text="${guard_heredoc}codex exec"
check "guard G6: 終端後のコマンドを止める" 'guard_expect "codex exec" "$command_text"'
command_text="cat <<'BODY'; codex exec"$'\n'"$guard_body"$'\nBODY\n'
check "guard G6: heredoc と同じ行の別セグメントを止める" 'guard_expect "codex exec" "$command_text"'
for command_text in $'cat 3<<-EOF <<END\n\tcodex exec\n\tEOF\ntmux new-window codex\nEND' \
	"cat <<< 'codex exec'" "printf '%s\n' '$guard_body'" "printf '%s\n' codex exec" \
	': # codex exec' ': \; codex exec'; do
	check "guard G6: ${command_text//$'\n'/\\n} の本文や引数を通す" 'guard_expect pass "$command_text"'
done

for command_text in "codex exec; printf '" $'codex exec; cat <<EOF\n未終端' '"$TOOL" codex exec' \
	'codex exec; if true; then :; fi' 'codex exec; echo $(printf test)' 'tmux new-window -Z codex'; do
	check "guard G7: ${command_text//$'\n'/\\n} の解析不能は通す" 'guard_expect pass "$command_text"'
done
guard_capture "gh pr merge 5; codex exec; printf '"
check "guard G7: 解析不能でも旧規則は働く" '[ "$guard_rc" -eq 2 ] && [ ! -s "$TMP/guard.out" ] && cmp -s "$TMP/guard-merge.err" "$TMP/guard.err"'

rm "$PROJ/.claude/harness.json"
check "guard: harness.json が無いプロジェクトでは何もしない" '[ "$(guard "gh pr merge 5")" = 0 ]'

check "guard: PR 専用入口を通す" '[ "$(guard "harness-pr request --pr 25")" = 0 ] && [ "$(guard "harness-merge --pr 25")" = 0 ]'

# --- engine 側の設定（リポジトリに何も置かない形） ---------------------------------
DLEH="$TMP/dle-home"
mkdir -p "$DLEH/projects/kishimen-tool"
echo '{ "project": "kishimen-tool", "maxParallel": 4 }' >"$DLEH/projects/kishimen-tool/harness.json"
check "config: リポジトリに無ければ engine 側の設定を読む" '[ "$(DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool "$BIN/harness-config" .maxParallel 3)" = 4 ]'
check "config: DLE_PROJECT が無ければ engine 側は見ない" '[ "$(DLE_HOME="$DLEH" "$BIN/harness-config" .maxParallel 3)" = 3 ]'
echo '{ "maxParallel": 2 }' >"$PROJ/.claude/harness.json"
check "config: リポジトリに置いてあればそちらを優先する" '[ "$(DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool "$BIN/harness-config" .maxParallel 3)" = 2 ]'
rm "$PROJ/.claude/harness.json"
gguard() { jq -nc --arg c "$1" '{tool_input:{command:$c}}' | env "${@:2}" "$BIN/harness-guard" >/dev/null 2>&1; echo $?; }
check "guard: engine 側の設定があれば働く" '[ "$(gguard "gh pr merge 5" DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool)" = 2 ]'
check "guard: native モードでは何もしない（独自のループの gh pr merge を止めない）" '[ "$(gguard "gh pr merge 5" DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool DLE_LOOP=native)" = 0 ]'
check "guard: 設定の無いプロジェクトでは何もしない" '[ "$(gguard "gh pr merge 5" DLE_HOME="$DLEH" DLE_PROJECT=oogiri-doc)" = 0 ]'
check "guard G5: engine 側の設定があれば Codex の直接起動を止める" 'guard_expect "codex exec" "codex exec" DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool'
check "guard G5: native モードでは Codex の直接起動を通す" 'guard_expect pass "codex exec" DLE_HOME="$DLEH" DLE_PROJECT=kishimen-tool DLE_LOOP=native'
check "guard G5: 設定が無ければ Codex の直接起動を通す" 'guard_expect pass "codex exec" DLE_HOME="$DLEH" DLE_PROJECT=oogiri-doc'

# --- C16: 設定 home と実行 home の分離 -------------------------------------------
(
	C16="$TMP/config16"
	MAIN16="$C16/main"
	CWD16="$C16/wt"
	LEGACY16="$C16/legacy home"
	CONFIG16="$C16/config home"
	USER16="$C16/user"
	mkdir -p "$MAIN16/.claude" "$CWD16" "$USER16"
	for base in "$LEGACY16" "$MAIN16/legacy relative" "$USER16/.discord-loop-engine"; do
		mkdir -p "$base/projects/fixture"
		echo '{"project":"legacy"}' > "$base/projects/fixture/harness.json"
	done
	for base in "$CONFIG16" "$MAIN16/config relative"; do
		mkdir -p "$base/projects/fixture"
		echo '{"project":"config-home"}' > "$base/projects/fixture/harness.json"
	done
	echo '{"project":"explicit"}' > "$C16/explicit.json"
	cd "$CWD16" || exit 1
	export CLAUDE_PROJECT_DIR="$MAIN16" DLE_PROJECT=fixture
	unset HARNESS_CONFIG DLE_HOME DLE_CONFIG_HOME
	config16() { env HOME="$USER16" "$@" "$BIN/harness-config" "${ARGS16[@]}"; }
	assert16() {
		local expected_path="$1" expected_value="$2"
		shift 2
		ARGS16=(--path)
		[ "$(config16 "$@")" = "$expected_path" ] || return 1
		ARGS16=(.project)
		[ "$(config16 "$@")" = "$expected_value" ]
	}
	missing16() {
		ARGS16=(.project)
		config16 "$@" >/dev/null 2>&1
		[ "$?" = 1 ] || return 1
		ARGS16=(.project fallback)
		[ "$(config16 "$@")" = fallback ]
	}
	for runtime in unset '' "$LEGACY16" 'legacy relative'; do
		RUNTIME16=()
		case "$runtime" in
		unset) BASE16="$USER16/.discord-loop-engine" ;;
		'') BASE16="$USER16/.discord-loop-engine"; RUNTIME16=(DLE_HOME=) ;;
		/*) BASE16="$runtime"; RUNTIME16=("DLE_HOME=$runtime") ;;
		*) BASE16="$MAIN16/$runtime"; RUNTIME16=("DLE_HOME=$runtime") ;;
		esac
		for config in unset '' "$CONFIG16" 'config relative'; do
			CONFIG_ENV16=()
			VALUE16=legacy
			EXPECTED16="$BASE16/projects/fixture/harness.json"
			case "$config" in
			unset) ;;
			'') CONFIG_ENV16=(DLE_CONFIG_HOME=) ;;
			/*) CONFIG_ENV16=("DLE_CONFIG_HOME=$config"); EXPECTED16="$config/projects/fixture/harness.json"; VALUE16="config-home" ;;
			*) CONFIG_ENV16=("DLE_CONFIG_HOME=$config"); EXPECTED16="$MAIN16/$config/projects/fixture/harness.json"; VALUE16="config-home" ;;
			esac
			check "C16: home=$runtime config=$config のパスと値" 'assert16 "$EXPECTED16" "$VALUE16" "${RUNTIME16[@]}" "${CONFIG_ENV16[@]}"'
		done
	done
	check "C16: 専用設定homeでもworktreeRootは実行homeの兄弟" 'ARGS16=(--worktree-root); [ "$(config16 "DLE_HOME=$LEGACY16" "DLE_CONFIG_HOME=$CONFIG16")" = "$LEGACY16-worktrees/fixture" ]'
	echo '{"project":"repo"}' > "$MAIN16/.claude/harness.json"
	check "C16: repoは設定homeに優先する" 'assert16 "$MAIN16/.claude/harness.json" repo "DLE_HOME=$LEGACY16" "DLE_CONFIG_HOME=$CONFIG16"'
	check "C16: 明示指定はrepoと設定homeに優先する" 'assert16 "$C16/explicit.json" explicit "HARNESS_CONFIG=$C16/explicit.json" "DLE_CONFIG_HOME=$CONFIG16"'
	check "C16: 欠損した明示指定はfallbackしない" 'ARGS16=(--path); [ "$(config16 "HARNESS_CONFIG=$C16/missing.json" "DLE_CONFIG_HOME=$CONFIG16")" = "$C16/missing.json" ] && missing16 "HARNESS_CONFIG=$C16/missing.json" "DLE_CONFIG_HOME=$CONFIG16"'
	rm "$MAIN16/.claude/harness.json"
	check "C16: 登録名なしでは設定homeを使わない" 'ARGS16=(--path); [ "$(config16 DLE_PROJECT= "DLE_CONFIG_HOME=$CONFIG16")" = "$MAIN16/.claude/harness.json" ] && ARGS16=(.project fallback) && [ "$(config16 DLE_PROJECT= "DLE_CONFIG_HOME=$CONFIG16")" = fallback ]'
	check "C16: 設定home欠損時は旧homeを探し直さない" 'ARGS16=(--path); [ "$(config16 "DLE_HOME=$LEGACY16" "DLE_CONFIG_HOME=$C16/missing")" = "$MAIN16/.claude/harness.json" ] && missing16 "DLE_HOME=$LEGACY16" "DLE_CONFIG_HOME=$C16/missing"'
	check "C16: 全候補欠損は終了1、既定値付きは終了0" 'missing16 "DLE_HOME=$C16/missing"'
	printf '%s %s\n' "$pass" "$fail" > "$C16/counts"
) || exit 1
read -r pass fail < "$TMP/config16/counts"

# --- harness-hook / harness-gate ------------------------------------------------
HP="$TMP/hookproj"
mkdir -p "$HP/.claude"
git -C "$HP" init -q
cat >"$HP/.claude/harness.json" <<'JSON'
{
  "setup": ["echo setup >> log"],
  "gate": [{ "name": "ok", "run": "true" }],
  "hooks": {
    "afterWorktree": ["echo after {n} >> log", "echo \"$HARNESS_ISSUE:$HARNESS_PR\" >> log"],
    "beforePR": ["echo before-pr >> log"],
    "beforeMerge": ["echo one >> log", "false", "echo never >> log"]
  },
  "ciTriage": "echo legacy-triage >> log"
}
JSON
hook() { (cd "$HP" && CLAUDE_PROJECT_DIR="$HP" "$BIN/harness-hook" "$@") >/dev/null 2>&1; echo $?; }
rm -f "$HP/log"
check "hook: afterWorktree は setup の後に hooks を順に実行し、{n} と環境変数を渡す" '[ "$(hook afterWorktree --issue 7 --pr 9)" = 0 ] && [ "$(cat "$HP/log")" = "$(printf "setup\nafter 7\n7:9")" ]'
rm -f "$HP/log"
check "hook: 失敗したら止め、後のコマンドは実行しない" '[ "$(hook beforeMerge)" = 1 ] && [ "$(cat "$HP/log")" = one ]'
rm -f "$HP/log"
check "hook: onCIRed が無ければ以前の ciTriage を使う" '[ "$(hook onCIRed)" = 0 ] && [ "$(cat "$HP/log")" = legacy-triage ]'
check "hook: 不明なフェーズは拒否" '[ "$(hook nope)" = 2 ]'
check "hook: 設定の無いリポジトリでは何もしない" '[ "$(cd "$TMP" && CLAUDE_PROJECT_DIR="$TMP" "$BIN/harness-hook" beforePR >/dev/null 2>&1; echo $?)" = 0 ]'
rm -f "$HP/log"
gate_out="$(cd "$HP" && CLAUDE_PROJECT_DIR="$HP" "$BIN/harness-gate" 2>&1)"
check "gate: gate の後に hooks.beforePR を実行して結果に載せる" 'grep -q "✅ hooks.beforePR" <<<"$gate_out" && [ "$(cat "$HP/log")" = before-pr ]'
jq '.hooks.beforePR = ["false"]' "$HP/.claude/harness.json" >"$TMP/h.json" && mv "$TMP/h.json" "$HP/.claude/harness.json"
(cd "$HP" && CLAUDE_PROJECT_DIR="$HP" "$BIN/harness-gate" >/dev/null 2>&1)
check "gate: hooks.beforePR が失敗したらゲートも失敗" '[ $? -eq 1 ]'

echo ""
source "$ROOT/tests/harness/quality.sh" || exit 1
source "$ROOT/tests/harness/worktrees.sh" || exit 1
source "$ROOT/tests/harness/attach.sh" || exit 1
source "$ROOT/tests/harness/runner.sh" || exit 1
source "$ROOT/tests/harness/phase-refresh.sh" || exit 1

# --- Issue #99: 同名チェックとマージ判定 --------------------------------------
merge99_cases() {
	jq -nc '
		def url($run): "https://github.com/example/project/actions/runs/" + $run;
		def job($start; $end; $conclusion; $run):
			{__typename:"CheckRun", name:"e2e", workflowName:"Local E2E", status:"COMPLETED", conclusion:$conclusion,
			 startedAt:("2026-11-28T"+$start+"Z"), completedAt:("2026-11-28T"+$end+"Z"), detailsUrl:url($run)};
		def context($state; $time): {__typename:"StatusContext", context:"e2e", state:$state, startedAt:("2026-11-28T"+$time+"Z")};
		def pair($id; $input; $ci; $required): {id:$id, input:$input, ci:$ci, required:$required, modes:["ci","required"]};
		def stop($id; $input; $diagnostic): pair($id; $input; $diagnostic; $diagnostic);
		def pass($id; $input): pair($id; $input; []; []);
		def reversed: ., (.id += "-reverse" | .input |= reverse);
		job("08:51:05";"08:51:05";"CANCELLED";"46127719892") | .detailsUrl += "/job/140925909467" | . as $old
		| (job("09:41:32";"09:45:34";"SUCCESS";"46127720557") | .detailsUrl += "/job/140937895464") as $new
		| job("09:40:00";"09:41:02";"CANCELLED";"101") as $a
		| job("09:41:00";"09:45:00";"SUCCESS";"102") as $b
		| job("09:00:00";"09:10:00";"FAILURE";"201") as $early
		| job("09:02:00";"09:12:00";"SUCCESS";"202") as $parallel
		| job("09:51:00";"09:55:00";"SUCCESS";"103") as $late
		| job("09:40:00";"09:50:00";"SUCCESS";"101") as $long
		| ["e2e","時刻不明"] as $time
		| ["e2e","CANCELLED","重なり","run ID 不明"] as $unknown
		| "0001-01-01T00:00:00Z" as $zero
		| (pass("S1-pr1248"; [$old,$new]) | .modes += ["both"] | reversed),
		  (["FAILURE","CANCELLED"][] as $state
		   | stop("S2-latest-"+$state; [$old|.conclusion="SUCCESS",$new] ; []) | .input[1].conclusion=$state
		   | .ci=["e2e",$state] | .required=.ci),
		  (pass("S3a-touching"; [($a|.completedAt=$b.startedAt),$b]) | reversed),
		  (pass("S3a-sequential-no-url"; [($a|.completedAt=$b.startedAt|del(.detailsUrl)),($b|del(.detailsUrl))]) | reversed),
		  (["FAILURE","CANCELLED","NEUTRAL","SUCCESS"][] as $state | (if $state=="SUCCESS" then [] else ["e2e",$state,"逆転"] end) as $why
		   | pair("S3a-inversion-"+$state; [$long,($b|.conclusion=$state)]; (if $state=="NEUTRAL" then [] else $why end); $why) | reversed),
		  (stop("S3a-inversion-latest-red"; [($long|.conclusion="FAILURE"),$b]; ["e2e","FAILURE"]) | reversed),
		  (stop("S3a-inversion-tied"; [$long,($b|.conclusion="FAILURE"),job("09:43:00";"09:50:00";"SUCCESS";"110")]; ["e2e","FAILURE","逆転"]) | reversed),
		  (["FAILURE","TIMED_OUT","ACTION_REQUIRED","SKIPPED","SUCCESS"][] as $state
		   | (if $state=="SUCCESS" then [] else ["e2e",$state,"重なり"] end) as $why
		   | pair("S3a-parallel-"+$state; [($early|.conclusion=$state),$parallel]; (if $state=="SKIPPED" then [] else $why end); $why) | reversed),
		  (stop("S3a-parallel-same-start"; [$early,($parallel|.startedAt=$early.startedAt)]; ["e2e","FAILURE","重なり"]) | reversed),
		  (stop("S3a-parallel-earlier-pair"; [$early,$parallel,$late]; ["e2e","FAILURE","重なり"]) | reversed),
		  (pass("S3a-cancel-other-run"; [$a,$b]) | .modes += ["both"] | reversed),
		  (pass("S3a-cancel-larger-old-id"; [($a|.detailsUrl=url("999")),$b]) | reversed),
		  (pass("S3a-cancel-large-ids"; [($a|.detailsUrl=url("9007199254740992")),($b|.detailsUrl=url("9007199254740993"))]) | reversed),
		  (pass("S3a-cancel-case-url"; [($a|.detailsUrl="https://GITHUB.COM/Example/Project/actions/runs/101"),$b]) | reversed),
		  (["FAILURE","TIMED_OUT","ACTION_REQUIRED"][] as $state
		   | stop("S3a-cancel-shape-"+$state; [($a|.conclusion=$state),$b]; ["e2e",$state,"重なり"]) | reversed),
		  (stop("S3a-cancel-same-run"; [$a,($b|.detailsUrl=$a.detailsUrl+"/job/400")]; ["e2e","CANCELLED","同一 run"]) | reversed),
		  (stop("S3a-cancel-same-run-sequential"; [$a,($b|.detailsUrl=$a.detailsUrl|.startedAt="2026-11-28T09:42:00Z")]; ["e2e","CANCELLED","同一 run"]) | reversed),
		  (pass("S3a-failure-same-run-sequential"; [($a|.conclusion="FAILURE"),($b|.detailsUrl=$a.detailsUrl|.startedAt="2026-11-28T09:42:00Z")]) | reversed),
		  (stop("S3a-cancel-same-old-run"; [$a,$b,($early|.conclusion="SUCCESS"|.detailsUrl=$a.detailsUrl+"/job/401")]; ["e2e","CANCELLED","同一 run"]) | reversed),
		  ([["missing",null],["null",null],["empty",""],["number",1],["zero",url("0")],["leading-zero",url("0101")],
		    ["non-numeric",url("bad")],["host",($a.detailsUrl|sub("github.com";"other.example"))],
		    ["repo",($a.detailsUrl|sub("/project/";"/else/"))],["query","https://github.com/example/project?path=/actions/runs/303"],
		    ["fragment","https://github.com/example/project#/actions/runs/303"],["path",url("303")+"/extra"],
		    ["newline",url("303")+"\n"],["userinfo","https://user@github.com/example/project/actions/runs/303"],
		    ["port","https://github.com:443/example/project/actions/runs/303"],["encoded",url("%33")],
		    ["space",url("303")+" "],["path-case",($a.detailsUrl|sub("/runs/";"/Runs/"))]][] as [$label,$bad]
		   | range(2) as $index | [$a,$b] | .[$index] |= (if $label=="missing" then del(.detailsUrl) else .detailsUrl=$bad end)
		   | stop("S3a-url-"+$label+"-"+($index|tostring); .; $unknown)),
		  (stop("S3a-tied-unknown"; [$a,$b,($b|del(.detailsUrl))]; $unknown) | reversed),
		  (stop("S3a-tied-same-run"; [$a,$b,($b|.detailsUrl=$a.detailsUrl)]; ["CANCELLED","同一 run"]) | reversed),
		  (stop("S3a-overlap-other-unknown"; [$a,$b,($a|.conclusion="SUCCESS"|del(.detailsUrl))]; $unknown) | reversed),
		  (stop("S3a-invalid-approval-url"; [$a,$b]; $unknown) | .gateUrl="https://github.com/example/project/pull/99#issuecomment-10" | reversed),
		  (["FAILURE","CANCELLED","NEUTRAL"][] as $state | ["e2e",$state] as $why
		   | pair("S3a-cancel-latest-"+$state; [$a,($b|.conclusion=$state)]; (if $state=="NEUTRAL" then [] else $why end); $why) | reversed),
		  (stop("S3a-cancel-tied"; [$a|.completedAt=$b.completedAt]; ["CANCELLED"]) | .input += [$b] | reversed),
		  (stop("S3a-cancel-newest"; [($a|.completedAt=$long.completedAt),$b]; ["CANCELLED"]) | reversed),
		  (pass("S3a-cancel-same-start"; [$a,($b|.startedAt=$a.startedAt)]) | reversed),
		  stop("S3a-cancel-start-zero"; [($a|.startedAt=$zero),$b]; $time),
		  stop("S3a-cancel-unfinished"; [$a,($b|.status="IN_PROGRESS"|.completedAt=$zero)]; ["pending(IN_PROGRESS)"]),
		  stop("S3a-cancel-zero-completion"; [$a,($b|.completedAt=$zero)]; ["未完了"]),
		  stop("S3a-cancel-fallback"; [($a|del(.completedAt)),$b]; $time),
		  stop("S3a-cancel-workflow-empty"; [($a,$b|.workflowName="")]; ["CANCELLED","ワークフロー名不明"]),
		  stop("S3a-cancel-workflow-other"; [$a,($b|.workflowName="Release")]; ["Local E2E","CANCELLED"]),
		  stop("S3a-cancel-context"; [$a,context("SUCCESS";"09:45:00")]; ["Local E2E","CANCELLED"]),
		  stop("S3b-running-overlap"; [$long,($b|.status="IN_PROGRESS"|.conclusion=""|.completedAt=$zero)]; ["e2e","pending(IN_PROGRESS)"]),
		  stop("S3b-running-sequential"; [$long,($late|.status="IN_PROGRESS"|.conclusion=""|.completedAt=$zero)]; ["e2e","pending(IN_PROGRESS)"]),
		  pass("S3b-both-completed"; [$long,$b]),
		  (["IN_PROGRESS","QUEUED","WAITING","PENDING","REQUESTED"][] as $state
		   | ($b|.status=$state) as $pending
		   | stop("S3c-"+$state; [$long,($pending|del(.completedAt)|.conclusion="")]; ["pending("+$state+")"]),
		     stop("S3c-success-"+$state; [$long,$pending]; ["pending("+$state+")"]),
		     stop("S5b-mixed-"+$state; [($pending|.workflowName=""|.completedAt=$zero),context("SUCCESS";"10:00:00")]; ["pending("+$state+")"])),
		  ([["missing",null],["null",null],["empty",""],["unknown","OTHER"],["number",42]][] as [$label,$status]
		   | stop("S3c-status-"+$label; [($b|if $label=="missing" then del(.status) else .status=$status end)]; ["e2e","未完了"])),
		  ([["missing",null],["null",null],["empty",""],["zero",$zero]][] as [$label,$start]
		   | ($b|.status="QUEUED"|.conclusion=""|.completedAt=$zero|if $label=="missing" then del(.startedAt) else .startedAt=$start end) as $queued
		   | stop("S3d-start-new-"+$label; [$long,$queued]; ["pending(QUEUED)"]),
		     stop("S3d-start-old-"+$label; [($queued|del(.completedAt)),$late]; ["pending(QUEUED)"])),
		  stop("S3d-waiting-fraction-zero"; [$long,($b|.status="WAITING"|.startedAt="0001-01-01T00:00:00.000Z"|.completedAt=null|.conclusion="")]; ["pending(WAITING)"]),
		  stop("S3d-completed-zero"; [($b|.completedAt="0001-01-01T00:00:00.000000000Z")]; ["e2e","未完了"]),
		  ([["missing",null],["null",null],["empty",""],["zero",$zero],["invalid","bad"],["after","2026-11-28T10:00:00Z"]][] as [$label,$start]
		   | stop("S3d-completed-start-"+$label; [$long,($b|if $label=="missing" then del(.startedAt) else .startedAt=$start end)]; $time)),
		  ([["missing",null],["null",null],["empty",""],["invalid",false]][] as [$label,$end]
		   | ($b|if $label=="missing" then del(.completedAt) else .completedAt=$end end) as $fallback
		   | stop("S3e-early-"+$label; [$long,$fallback]; $time),
		     stop("S3e-late-"+$label; [$long,($fallback|.startedAt=$late.startedAt)]; $time)),
		  stop("S3e-both-fallback"; [($long,$b|del(.completedAt))]; $time),
		  pass("S3e-single-fallback"; [($b|del(.completedAt))]),
		  (stop("S4-tied-red"; [$b,($b|.conclusion="FAILURE")]; ["FAILURE"]) | reversed),
		  pass("S4-tied-green"; [$b,$b]),
		  pair("S4-tied-neutral"; [$b,($b|.conclusion="NEUTRAL")]; []; ["NEUTRAL"]),
		  stop("S4-fraction-tie"; [($a|.conclusion="FAILURE"|.completedAt="2026-11-28T09:45:00.1Z"),($b|.completedAt="2026-11-28T09:45:00.100Z")]; ["FAILURE"]),
		  pass("S4-fraction-order"; [($a|.completedAt="2026-11-28T09:41:00.01Z"|.conclusion="FAILURE"),($b|.startedAt="2026-11-28T09:41:00.02Z"|.completedAt="2026-11-28T09:41:00.1Z")]),
		  pass("S4-seconds"; [($a|.completedAt="2026-11-28T09:41:00.999999999Z"|.conclusion="FAILURE"),($b|.startedAt="2026-11-28T09:41:01Z"|.completedAt="2026-11-28T09:41:02Z")]),
		  ([["date","2026-02-30T00:00:00Z"],["precision","2026-11-28T09:45:00.1234567890Z"],["timezone","2026-11-28T09:45:00+00:00"]][] as [$label,$end]
		   | stop("S4-time-"+$label; [$long,($b|.completedAt=$end)]; $time)),
		  stop("S5a-older-red"; [($a|.workflowName="CI"|.conclusion="FAILURE"),($b|.workflowName="Release")]; ["e2e","CI","FAILURE"]),
		  stop("S5a-newer-red"; [($a|.workflowName="CI"|.conclusion="SUCCESS"),($b|.workflowName="Release"|.conclusion="FAILURE")]; ["e2e","Release","FAILURE"]),
		  pass("S5a-both-green"; [($a|.workflowName="CI"|.conclusion="SUCCESS"),($b|.workflowName="Release")]),
		  pair("S5a-neutral"; [($a|.workflowName="CI"|.conclusion="NEUTRAL"),($b|.workflowName="Release")]; []; ["e2e","CI","NEUTRAL"]),
		  stop("S5a-only-one-workflow"; [($old|del(.workflowName)),$new]; ["e2e","CANCELLED"]),
		  ([["missing",null],["null",null],["empty",""]][] as [$label,$workflow]
		   | stop("S5a-workflow-"+$label; [($old|if $label=="missing" then del(.workflowName) else .workflowName=$workflow end),($new|.workflowName="")]; ["CANCELLED","ワークフロー名不明"])),
		  (stop("S5a-key-delimiter"; [($old|.workflowName="CI"|.name="Build:test"),($new|.workflowName="CI:Build"|.name="test")]; ["Build:test","CI","CANCELLED"]) | .name="Build:test"),
		  (["ci","CI "][] as $workflow | stop("S5a-key-"+($workflow|@uri); [($old|.workflowName="CI"),($new|.workflowName=$workflow)]; ["e2e","CI","CANCELLED"])),
		  (pair("S5a-workflow-not-name"; [$b]; []; ["Local E2E","未実行"]) | .name="Local E2E"),
		  pass("S5b-older-context-red"; [context("FAILURE";"09:40:00"),context("SUCCESS";"09:45:00")]),
		  (["FAILURE","PENDING","EXPECTED"][] as $state
		   | stop("S5b-context-"+$state; [context("SUCCESS";"09:40:00"),context($state;"09:45:00")]; ["e2e",$state])),
		  stop("S5b-context-tied"; [context("SUCCESS";"09:45:00"),context("FAILURE";"09:45:00")]; ["FAILURE"]),
		  stop("S5b-context-no-time"; [context("SUCCESS";"09:45:00"),(context("SUCCESS";"09:40:00")|del(.startedAt))]; $time),
		  stop("S5b-separate-old-check"; [$old,context("SUCCESS";"09:45:00")]; ["Local E2E","CANCELLED"]),
		  stop("S5b-separate-old-context"; [context("FAILURE";"09:40:00"),$b]; ["e2e","FAILURE"]),
		  stop("S5b-mixed-axis"; [($b|.workflowName=""),context("SUCCESS";"09:45:00")]; ["e2e","時刻不明","比較軸"]),
		  stop("S5b-mixed-start-zero"; [($b|.workflowName=""|.startedAt=$zero|.status="QUEUED"),context("SUCCESS";"10:00:00")]; ["pending(QUEUED)"]),
		  pair("S6-empty"; []; []; ["e2e","未実行"]),
		  pair("S6-null"; null; []; ["statusCheckRollup"]),
		  stop("S6-object"; {}; ["statusCheckRollup"]),
		  (stop("S6-missing"; []; ["statusCheckRollup"]) | .ciRaw={mergeable:"MERGEABLE"} | .requiredRaw={headRefOid:("a"*40)}),
		  (["multi","malformed","empty","nonobject"][] as $label
		   | ({"multi":"{\"mergeable\":\"MERGEABLE\",\"statusCheckRollup\":[]}\n{}", "malformed":"{","empty":"","nonobject":"[]"}[$label]) as $raw
		   | pair("S6-raw-"+$label; []; ["statusCheckRollup"]; ["違います"])
		     | .ciRaw=$raw | .requiredRaw=(if $label=="multi" then ({headRefOid:("a"*40),statusCheckRollup:[$b]}|tojson)+"\n{}" else $raw end) | .requiredReason="request-stale"),
		  ([["nonobject","x"],["type",($b|.__typename="Unknown")],["no-type",($b|del(.__typename))],
		    ["name",($b|.name="")],["name-type",($b|.name=1)],["no-name",($b|del(.name))],
		    ["context-name",(context("SUCCESS";"09:40:00")|del(.context)|.name="e2e")],
		    ["workflow-bool",($b|.workflowName=false)],["workflow-number",($b|.workflowName=2)],
		    ["workflow-context",(context("SUCCESS";"09:40:00")|.workflowName="CI")]][] as [$label,$bad]
		   | stop("S6-shape-"+$label; [$bad,$b]; ["statusCheckRollup"])),
		  ([["missing",null],["null",null],["empty",""],["unknown","OTHER"],["number",42],["wrong-enum","ERROR"]][] as [$label,$state]
		   | ($a|if $label=="missing" then del(.conclusion) else .conclusion=$state end) as $bad
		   | stop("S6-conclusion-single-"+$label; [$bad]; ["e2e","判定不能"]),
		     stop("S6-conclusion-old-"+$label; [$bad,$b]; ["e2e","判定不能"])),
		  (["SKIPPED","NEUTRAL","",true][] as $state
		   | stop("S6-context-state-"+($state|tostring); [(context("SUCCESS";"09:40:00")|.state=$state),context("SUCCESS";"09:45:00")]; ["e2e","判定不能"])),
		  (pair("S6-mergeable-priority"; {}; ["base"]; []) | .modes=["ci"] | .mergeable="CONFLICTING" | .ciReason="mergeable-unconfirmed"),
		  (pass("S7-pr1248-no-ok"; [$old,$new]) | .modes=["both"] | .earlyReason="request-inactive" | .noOK=true),
		  (pass("S7-overlap-no-ok"; [$a,$b]) | .modes=["both"] | .earlyReason="request-inactive" | .noOK=true),
		  (pass("S7-overlap-ng"; [$a,$b]) | .modes=["both"] | .earlyReason="github-ng" | .noOK=true | .ownerBody="NG"),
		  (pass("S7-overlap-stale"; [$a,$b]) | .modes=["both"] | .earlyReason="request-stale" | .staleHead=true),
		  (pair("S7-overlap-required-stale"; [$a,$b]; []; ["違います"]) | .modes=["both"] | .requiredReason="request-stale" | .requiredHead=("d"*40)),
		  (pass("S7-overlap-hook"; [$a,$b]) | .modes=["both"] | .hookFail=true),
		  (pass("S8-pr1248"; [$old,$new]) | .pr="9" | .modes+=["both"]),
		  (stop("S8-latest-red"; [$b,($late|.conclusion="FAILURE")]; ["FAILURE"]) | .pr="9"),
		  (stop("S8-parallel"; [$early,$parallel]; ["FAILURE","重なり"]) | .pr="9"),
		  (pass("S8-other-run"; [$a,$b]) | .pr="9" | .modes+=["both"]),
		  (stop("S8-same-run"; [$a,($b|.detailsUrl=$a.detailsUrl)]; ["CANCELLED","同一 run"]) | .pr="9"),
		  (stop("S8-running"; [$long,($b|.status="IN_PROGRESS"|.completedAt=$zero)]; ["pending(IN_PROGRESS)"]) | .pr="9"),
		  (stop("S8-other-workflow"; [$early,($parallel|.workflowName="Release")]; ["Local E2E","FAILURE"]) | .pr="9")
		| .modes[] as $mode | .mode=$mode | del(.modes)'
}

merge99_case() (
	local local_case="$1" data="$2" dest diagnostic
	cd "$local_case" || return 1
	export HARNESS_CONFIG="$PWD/harness.json" CLAUDE_PROJECT_DIR="$PWD" MEDIA_LOG="$PWD/events"
	export DLE_HOME="$PWD" DLE_SOCKET="$PWD/none.sock"
	local mode pr head merge_name required_enabled reason diagnostics ci_views required_views status=0
	mode="$(jq -r .mode <<<"$data")"
	pr="$(jq -r '.pr // "5"' <<<"$data")"
	head="$(jq -r .head "$merge99_base/gh-state.json")"
	merge_name="$(jq -r '.name // "e2e"' <<<"$data")"
	required_enabled="$(jq -r '.mode != "ci" or (.ci | length) > 0' <<<"$data")"
	local -a argv=(3) env99=()
	if [ "$pr" = 9 ]; then argv+=(--pr 9); fi
	jq --argjson data "$data" --arg pr "$pr" '
		.labels -= ["harness:merge-ok"]
		| .comments[0].html_url = ($data.gateUrl // (.comments[0].html_url | sub("/pull/5#"; "/pull/"+$pr+"#")))
		| if $data.noOK then .comments |= .[:1] else . end
		| if $data.ownerBody then .comments += [{id:20, user:{login:"owner"}, body:$data.ownerBody,
			created_at:"2026-10-27T00:00:11Z", updated_at:"2026-10-27T00:00:11Z", html_url:"approved"}] else . end
		| if $data.staleHead then .head = ("d"*40) else . end
		| if $pr == "9" then .prs[$pr] = {head,comments,reviews} | .comments=[] else . end' 		"$merge99_base/gh-state.json" > gh-state.json || return 1
	cp gh-state.json before.json || return 1
	jq --argjson required_enabled "$required_enabled" --arg name "$merge_name" --argjson data "$data" '
		if $required_enabled then .merge.requiredChecks=[$name] else del(.merge) end
		| .hooks.beforeMerge = (if $data.hookFail then ["false"] else ["echo beforeMerge > \"$CLAUDE_PROJECT_DIR/hook-marker\""] end)' 		"$merge99_base/harness.json" > harness.json || return 1
	: > events
	case "$mode" in
		ci|both)
			env99+=("CI_ROLLUP=$(jq -c .input <<<"$data")")
			if jq -e 'has("ciRaw")' <<<"$data" >/dev/null; then
				env99+=("CI_ROLLUP_RAW=$(jq -r '.ciRaw | if type=="string" then . else tojson end' <<<"$data")")
			fi
			;;
	esac
	case "$mode" in
		required|both)
			env99+=("ROLLUP=$(jq -c .input <<<"$data")")
			if jq -e 'has("requiredRaw")' <<<"$data" >/dev/null; then
				env99+=("ROLLUP_RAW=$(jq -r '.requiredRaw | if type=="string" then . else tojson end' <<<"$data")")
			fi
			;;
	esac
	env99+=("MERGEABLE=$(jq -r '.mergeable // "MERGEABLE"' <<<"$data")" "ROLLUP_HEAD=$(jq -r --arg head "$head" '.requiredHead // $head' <<<"$data")")
	reason="$(jq -r '
		if .earlyReason then .earlyReason
		elif .mode != "required" and (.ci|length)>0 then .ciReason // "ci-not-green"
		elif (.mode=="required" or .mode=="both") and (.required|length)>0 then .requiredReason // "required-checks-unmet"
		elif .hookFail then "before-merge-failed" else "" end' <<<"$data")"
	diagnostics="$(jq -r '
		if .earlyReason then empty
		elif .mode != "required" and (.ci|length)>0 then .ci[]
		elif .mode=="required" or .mode=="both" then .required[]
		else empty end' <<<"$data")"
	env "${env99[@]}" "$BIN/harness-merge" "${argv[@]}" >stdout 2>stderr || status=$?
	printf '%s\n' "$status" >rc
	cp gh-state.json after.json || return 1
	if [ -n "${MERGE_TEST_ARTIFACT_DIR:-}" ]; then
		dest="$MERGE_TEST_ARTIFACT_DIR/$local_case"
		mkdir -p "$dest" && cp rc stdout stderr events before.json after.json "$dest/" || return 1
		if [ -f hook-marker ]; then cp hook-marker "$dest/" || return 1
		else rm -f "$dest/hook-marker" || return 1; fi
	fi

	ci_views=1
	required_views=1
	if [ "$required_enabled" = false ] || [[ "$reason" = ci-not-green || "$reason" = mergeable-unconfirmed ]]; then required_views=0; fi
	if jq -e 'has("earlyReason")' <<<"$data" >/dev/null; then ci_views=0; required_views=0; fi
	[ -f stdout ] && [ -f stderr ] && [ -f events ] && [ -s rc ] || return 1
	jq -es 'all(.[]; (.head | test("^[a-f0-9]{40}$")) and (.labels | type=="array"))' before.json after.json >/dev/null || return 1
	[ "$(grep -Fxc "ci-view $pr" events)" = "$ci_views" ] &&
		[ "$(grep -Fxc "rollup-view $pr" events)" = "$required_views" ] || return 1
	if [ -z "$reason" ]; then
		[ "$status" = 0 ] && [ -f hook-marker ] && [ "$(cat hook-marker)" = beforeMerge ] &&
			[ "$(grep -c '^merge ' events)" = 1 ] && grep -Fxq "merge --merge --match-head-commit $head" events &&
			grep -Fxq "merge-target $pr" events && jq -e '.labels == []' after.json >/dev/null
	else
		[ "$status" = 1 ] && [ -s stderr ] && grep -Fq "harness-merge: $reason。" stderr &&
			[ ! -e hook-marker ] && ! grep -Eq '^(merge |merge-target |label$)' events &&
			cmp -s before.json after.json && ! grep -Fq '/actions/runs/' stderr || return 1
		if [ -n "$diagnostics" ]; then
			while IFS= read -r diagnostic; do grep -Fq -- "$diagnostic" stderr || return 1; done <<< "$diagnostics"
		fi
	fi
)

(
	export PATH="$ROOT/tests/harness/fixtures/media:$ROOT/tests/harness/fixtures:$PATH"
	export PHASE_STUB=1 DISCORD_WEBHOOK_URL="https://discord.com/api/webhooks/123/token?thread_id=456"
	unset CI_BAD CI_ROLLUP CI_ROLLUP_RAW ROLLUP ROLLUP_RAW ROLLUP_HEAD ROLLUP_FAIL GH_FAILURE
	mkdir -p "$TMP/merge99/base" && cd "$TMP/merge99" || exit 1
	merge99_base="$PWD/base"
	export HARNESS_CONFIG="$merge99_base/harness.json" CLAUDE_PROJECT_DIR="$merge99_base"
	export DLE_HOME="$merge99_base" DLE_SOCKET="$merge99_base/none.sock" MEDIA_LOG="$merge99_base/events" CURL_ARGS="$merge99_base/curl-args"
	jq -n --arg dir "$merge99_base" 		'{project:"fixture", repo:"example/project", owners:["owner"], worktreeRoot:($dir+"/worktrees"), notify:{envFiles:[], required:false}}' 		>"$HARNESS_CONFIG" || exit 1
	(cd "$merge99_base" && "$BIN/harness-phase" 3 awaiting-merge --pr 5 --comment "確認依頼") >"$merge99_base/setup.log" 2>&1 ||
		{ cat "$merge99_base/setup.log" >&2; exit 1; }
	jq '.comments += [{id:20, user:{login:"owner"}, body:"OK", created_at:"2026-10-27T00:00:11Z",
		updated_at:"2026-10-27T00:00:11Z", html_url:"approved"}]' "$merge99_base/gh-state.json" >"$merge99_base/approved.json" &&
		mv "$merge99_base/approved.json" "$merge99_base/gh-state.json" || exit 1
	merge99_cases > cases.jsonl && [ -s cases.jsonl ] || exit 1

	# 応答と作業領域をケースごとに分離し、少数ずつ並行実行してからまとめて集計する。
	merge99_wait() {
		local i
		for i in "${!pids[@]}"; do
			if wait "${pids[i]}"; then ok "${cases[i]}"; else
				ng "${cases[i]}"
				printf '  rc: %s\n' "$(cat "${cases[i]}/rc" 2>/dev/null)" >&2
				cat "${cases[i]}/stderr" >&2
			fi
		done
		pids=() cases=()
	}
	pids=() cases=()
	while IFS= read -r data; do
		case_dir="$(jq -r '.id + "/" + .mode' <<<"$data")"
		mkdir -p "$case_dir" || exit 1
		merge99_case "$case_dir" "$data" &
		pids+=("$!") cases+=("$case_dir")
		if [ "${#pids[@]}" -ge 8 ]; then merge99_wait; fi
	done < cases.jsonl
	merge99_wait
	printf '%s %s\n' "$pass" "$fail" >counts
) || exit 1
read -r pass fail < "$TMP/merge99/counts"

echo "passed: $pass, failed: $fail"
[ "$fail" -eq 0 ]
