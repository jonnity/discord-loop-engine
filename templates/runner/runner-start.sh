#!/bin/bash
# dle-runner@.service の ExecStart。runner を起動してよいか確認してから run.sh に exec する。
# root 所有で /usr/local/libexec/dle/ に置く（job に書き換えさせない）。
#
# 終了コード（systemd の Restart=always・RestartPreventExitStatus=71 と組む）:
#   71  起動してはいけない（public・登録なし・書式違反）。再試行されない
#   72  WSL interop が有効。再試行される（無効化されれば自動で起動する）
#   74  環境の不備（getent が空・runner ごとの HOME を用意できない など）。再試行される
#   75  判定できない（ネットワーク失敗・429・403・301・5xx）。再試行される
#   それ以外の失敗（想定外・構文エラー・127）も 71 以外なので、再試行される
# Why not ExecCondition: systemd 自身の exec 失敗（200 番台）が「条件を満たさない」扱いで再試行されない。
# Why not GitHub の API: 認証なしは 60 回/時間/IP で、3 runner が 60 秒おきに確認すると超える。Web ページは
#   private が 404、public が 200（認証なし）で、別のレート制限になる。git ls-remote はネットワーク失敗と
#   「private で認証を求められた失敗」を区別できず、失敗時に起動してしまう向きになるので使わない。
#
# テスト用の差し替え: DLE_CURL（curl の場所）・DLE_RUNNERS_ROOT（actions-runners の場所）・
#   DLE_INTEROP_FILE（binfmt の WSLInterop）。PATH 経由の差し替えは使わない（PATH は固定する）。
#   ユニットの UnsetEnvironment= で、manager の環境からは引き継がない。
#
# PATH: 確認処理（getent・stat・sed・head・curl）は /usr/bin:/bin のまま。run.sh に exec する直前だけ、
#   固定の /usr/local/bin:/usr/bin:/bin:<runner>/.cargo/bin を渡す（job が pwsh・rustup を使えるように）。
#   値は固定のリテラルと getent の結果を基にした runner の場所から組み立て、呼び出し元の PATH・ユニットの Environment=PATH は見ない。
# Why not HOME_DIR だけで判定: 実際の値は ROOT/name から組むため、差し替え先にも相対パスや : が入りうる。
#   DLE_RUNNERS_ROOT はテスト用で、ユニットでは UnsetEnvironment= により消えるが、直接起動でも不正な PATH を作らない。
# Why not 冒頭の PATH を広げる: 確認処理が /usr/local/bin のコマンドの差し替えに影響される。
# Why not 環境変数の HOME: manager 経由で入りうる。getent の結果（HOME_DIR）を使う。
# .cargo/bin を最後に置く理由: dle-runner が書ける場所なので、system ディレクトリのコマンドを同名で隠させない。
# dir が相対パスや : 入りのときは .cargo/bin を足さない（cd "$dir" の後に相対要素が PATH に入る・要素が分割される）。
# 同じ場合は Rust の2 homeも注入せず、既存どおり呼出元の値を引き継ぐ。正常時だけ runner ごとの値へ置き換える。
# HOME も同じ扱い（dir が不正なら注入せず引き継ぐ。正常時だけ <runner>/home に置き換える）。
# Why not PNPM_HOME を渡す: pnpm/action-setup は dest（既定 ~/setup-pnpm）を消して作り直し、PNPM_HOME を自分で上書きする。
#   dest は HOME で決まるので、HOME を runner ごとに分ける。
# Why not 共有の HOME に戻して起動する: <runner>/home が使えないまま黙って起動すると、pnpm の競合が気付かれずに再発する。74 で止める。

set -u
export PATH=/usr/bin:/bin
cd / || exit 74

CURL=${DLE_CURL:-/usr/bin/curl}
INTEROP=${DLE_INTEROP_FILE:-/proc/sys/fs/binfmt_misc/WSLInterop}
HOME_DIR=$(getent passwd "$(id -un)" | cut -d: -f6)
[ -n "$HOME_DIR" ] || exit 74
ROOT=${DLE_RUNNERS_ROOT:-$HOME_DIR/actions-runners}

# 引数は runner のディレクトリ名 1 個だけ（%i に ../x を渡されても、他の .runner を読まない）
[ "$#" -eq 1 ] || exit 71
name=$1
[[ $name =~ ^[a-z0-9][a-z0-9-]*$ ]] || exit 71
dir=$ROOT/$name
runner_file=$dir/.runner
[ -f "$runner_file" ] && [ ! -L "$runner_file" ] || exit 71
size=$(stat -c %s "$runner_file") || exit 74
[ "$size" -le 65536 ] || exit 71

# 登録先。.runner は job が書き換えられるが、書式（https://github.com/<owner>/<repo>）に合うものだけ使う
url=$(sed -n 's/.*"gitHubUrl"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$runner_file" | head -1)
re='^https://github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})$'
[[ $url =~ $re ]] || exit 71
owner=${BASH_REMATCH[1]}
repo=${BASH_REMATCH[2]}
[ "$repo" != "." ] && [ "$repo" != ".." ] || exit 71

# WSL interop が有効なら起動しない（Windows の実行ファイルが job から起動できる状態）。無効化されれば自動で起動する
if [ "$(head -n1 "$INTEROP" 2>/dev/null)" = "enabled" ]; then
	echo "WSL interop が有効なので起動しない（README の手順で無効化する）" >&2
	exit 72
fi

code=$("$CURL" --silent --max-time 10 --connect-timeout 5 --output /dev/null --write-out '%{http_code}' \
	"https://github.com/$owner/$repo")
rc=$?
[ "$rc" -eq 0 ] || exit 75
case $code in
404)
	cd "$dir" || exit 75
	run_path=/usr/local/bin:/usr/bin:/bin
	case $dir in
	/*:* | [!/]*) ;;
	*)
		export CARGO_HOME="$dir/.cargo" RUSTUP_HOME="$dir/.rustup"
		run_path=$run_path:$CARGO_HOME/bin
		run_home=$dir/home
		# シンボリックリンク・ディレクトリ以外は使わない（共有の HOME に戻すと競合が黙って再発する）
		if [ -L "$run_home" ] || { [ -e "$run_home" ] && [ ! -d "$run_home" ]; }; then
			echo "runner ごとの HOME（$run_home）がディレクトリでないので起動しない" >&2
			exit 74
		fi
		[ -d "$run_home" ] || mkdir -m 700 -- "$run_home" || exit 74
		export HOME="$run_home"
		;;
	esac
	PATH="$run_path" exec "$dir/run.sh"
	;;
200) exit 71 ;;
*) exit 75 ;;
esac
