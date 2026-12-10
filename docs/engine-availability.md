# WSL2 での engine の停止通知と自動復帰

WSL2 のユーザータイマーが engine の Unix ソケットに接続し、CLI としての正常な応答を受け取ったときだけ Healthchecks.io に合図を送ります。途絶の判定と Discord への通知は Healthchecks.io が行うため、PC や WSL が停止中でも届きます。監視は Claude を呼びません。

合図は UTC の毎時00分・30分と、タイマー開始から約1分後に送信します。IPC は3秒、通信は8秒で打ち切ります。一時障害時は2分後、その失敗から3分後までの2回だけ、IPC の確認からやり直します。1回の起動は最長5分45秒です。最初の成功を Healthchecks.io で確認した時点で監視が始まります。

スリープ中に定期時刻を過ぎ、WSL とユーザーマネージャーが継続していれば、復帰時に経過済みの時刻をまとめて1回実行します。短いスリープで次の定期時刻を越えなければ、その時刻に送ります。WSL が停止していた場合は、所有者が WSL を起動し、新しいユーザーマネージャーのタイマーから送ります。PC の強制ウェイクは行いません。平常運転から PC のスリープや電源断が1時間ほど続くと通知の時間帯に入ります。判定は最後の成功から85分で、直前に成功していた場合は Discord への配信を含めて約90分が目安です。期限前に合図が戻る停止や、IPC が正常なままの Discord Gateway・worker 単独の不調は通知対象外です。[systemd.timer](https://www.freedesktop.org/software/systemd/man/255/systemd.timer.html)

任意で system 側のタイマーも入れると、WSL が稼働中は約50分おきに、対象ユーザーマネージャーの起動を試みます。起動したユーザーマネージャーが既存の `dle.service` を開始します。すでに動作中のマネージャーはそのまま使います。

## 1. 所有者が導入前の状態を確認する

導入から撤去まで、対象 WSL・非 root ユーザー・Discord チャンネルをひとつずつ決めて作業してください。WSL の systemd、Bash、Python 3、Node.js 22.18 以降、外部サービスと Discord の管理権限が必要です。Node には管理された絶対パスを使用します。[WSL の systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd)

対象ユーザーの Bash で次を確認します。Bash の各ブロックは先頭からまとめて実行します。別のシェルに移る場合は、この手順で保存する対象 UID・配備元・記録先を手元に用意してください。

```bash
(
  set -euo pipefail
  recovery_uid=$(id -u)
  [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
  printf 'OK UID=%s\n' "$recovery_uid"
  ps -p 1 -o comm=
  systemctl --version
  test -x /usr/bin/systemctl
  loginctl show-user "$recovery_uid" -p Linger
  systemctl show "user@${recovery_uid}.service" -p LoadState -p ActiveState -p SubState -p MainPID
  systemctl --user cat dle.service
  systemctl --user show dle.service -p LoadState -p ActiveState -p SubState -p UnitFileState \
    -p NeedDaemonReload -p MainPID -p ControlGroup -p ExecStart -p Type -p KillMode \
    -p Restart -p FragmentPath -p DropInPaths -p WorkingDirectory
  systemctl --user list-dependencies --all default.target
  ss -xlpn
)
```

出力された UID が対象ユーザーと一致し、以下の期待値をすべて確認できたら次に進みます。

| 確認対象 | 期待する状態 |
| --- | --- |
| WSL と起動連鎖 | PID 1 が systemd、linger は `yes`。実効設定で `dle.service` が loaded、非 masked、active/running、`NeedDaemonReload=no`。次回のユーザーマネージャー起動で `default.target` の依存として起動する。 |
| 実行ファイルと単一起動 | `bin/dle start` から Node に `exec`、または同じ checkout の `src/cli.ts start` を Node で直接実行している。MainPID の実行ファイル・起動引数・cgroup から実効 Node と checkout を確認し、実効 DLE 設定と対象ソケットを割り出す。MainPID の engine だけが対象ソケットを所有し、所有者は対象ユーザー、ソケットの権限は0600。tmux などから別の engine が起動していない。|
| 実効設定と停止時の条件 | `Type=simple`（省略時も同じ）または `exec`、`Restart=on-failure`。 `KillMode=process` では engine の Node が MainPID。停止後に当該 engine と待ち受けが残らず、新しい MainPID に一意に移ることが必要。tmux・窓口・worker が残る配備では、それらが engine やソケットの別所有者でないことを確かめる。既に `control-group` の配備も同じ MainPID と単一起動の条件で確認する。 |

MainPID の引数や drop-in の中身はローカルで確認し、秘密は記録に転記しません。実効値や起動連鎖が不明・不一致、または証跡不足なら system 側の復帰タイマーの導入を止めます。導入済みなら復帰タイマーを止め、所有者が既存構成と変更の影響を確認します。エンジンとソケットを同定できない場合は送信タイマーの導入も止めます。所有者が既存構成を整えたら、事前確認からやり直します。外部通知がすでに正しいソケットを観測している場合は、通知と復旧手順で暫定運用できます。

既存の engine と送信プログラムは、互換な実行済みリビジョンを含む同じ安定した実運用 checkout を使います。Issue worktree、Claude plugin のバージョン別 cache・marketplace checkout、一時ディレクトリや fnm の対話シェル用 PATH は配備先に使いません。上で特定した checkout のルートに移動し、稼働版の full SHA を入力して配備元を照合します。稼働中の版が不明なら計画更新で起動版を揃えてから照合してください。

```bash
# 確認済みの実運用 checkout のルートで実行する。
(
  set -euo pipefail
  checkout=$(pwd -P)
  IFS= read -r -p '稼働版の full SHA: ' expected_sha
  [[ "$(git -C "$checkout" rev-parse --show-toplevel)" == "$checkout" ]]
  head_sha=$(git -C "$checkout" rev-parse HEAD)
  [[ "$head_sha" == "$expected_sha" ]]
  for relative_file in src/engine-heartbeat.ts templates/systemd/dle-healthy-ping.service.in \
    templates/systemd/dle-healthy-ping.timer templates/systemd/dle-user-recover@.service \
    templates/systemd/dle-user-recover@.timer; do
    git -C "$checkout" cat-file -e "HEAD:$relative_file"
    test -s "$checkout/$relative_file"
  done
  git -C "$checkout" diff --quiet HEAD -- src bin/dle package.json templates/systemd
  printf 'OK checkout=%s HEAD=%s\n' "$checkout" "$head_sha"
)
```

OK が出なければ中止してください。すべて一致したら、手元だけで読める記録先を作り、表示された絶対パスを控えます。

```bash
(
  set -euo pipefail
  install -d -m 0700 "$HOME/.local/state/dle-health"
  record=$(mktemp -d "$HOME/.local/state/dle-health/verify.XXXXXXXX")
  printf '記録先 %s\n' "$record"
)
```

`before.txt` に UTC、対象 UID、稼働版 SHA と開始時刻、linger、関連する unit・timer・symlink・資格情報の配置先の有無と状態を記録します。既存物を置き換える場合はバックアップのサイズ・モード・ハッシュを記録し、同名の別用途があればここで止めてください。資格情報の内容、journal 全文、ブラウザーの URL は記録から除きます。復旧時に開けるよう、[engine の復旧](#recovery) の手順も手元に控えます。

## 2. 外部 check と Discord を設定する

1. Healthchecks.io で専用の Simple check を作り、Period **30分**、Grace Time **55分**、Only POST、本文フィルターなしに設定します。Pause 時の設定は `Ignore the ping, stay in the paused state` を選びます。専用 check は無料枠で作成できます。[無料枠](https://healthchecks.io/pricing/)・[check の設定](https://healthchecks.io/docs/configuring_checks/)
2. 対象の通常の Discord チャンネルの「連携サービス → ウェブフック」で、表示名 `DLE 監視` の専用 webhook を作成します。通常の Execute Webhook の URL を、Healthchecks.io の汎用 Webhook integration の Down と Up の両方の URL 欄へブラウザー内で直接貼り付けます。[Discord の webhook 作成](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)
3. 両方の URL の末尾に `?wait=true` を付け、Discord のメッセージ作成応答を待つようにします。既存 query が必要な場合は `&` で区切り、元の `wait` を置き換えて `wait=true` が1つだけになるようにします。通常チャンネルの新規 URL の場合は query を `wait=true` だけにし、fragment や `/slack` は付けません。両方に POST、`Content-Type: application/json`、下記の固定 JSON を入力し、専用 check にのみ割り当てます。check の他の統合と同時通知になっていないこと、Discord の配信先と端末の通知設定も読み返してください。応答が失われて外部サービスが再試行した場合、同じ通知が複数届くことがあります。[Discord Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)・[Healthchecks.io の通知設定](https://healthchecks.io/docs/configuring_notifications/)・[配信の再試行](https://blog.healthchecks.io/2024/10/how-healthchecks-io-sends-webhook-notifications/)

Down

```json
{"content":"DLE の正常合図が途絶えました。Windows で `wsl.exe --list --verbose` を実行し、対象の WSL が停止中なら起動してください。稼働中なら WSL で `id -u` を確認し、その数値を入れた `systemctl status user@<UID>.service` と、対象ユーザーの `systemctl --user status dle.service` を順に確認してください。ユーザーマネージャーが停止中なら自動復帰タイマーの次回起動を確認してください。両方が稼働中で合図が戻らない場合は、送信ユニットの結果と通信を確認してください。戻らない場合は導入時に保存した「engine の復旧」手順を開いてください。","allowed_mentions":{"parse":[]}}
```

Up

```json
{"content":"DLE の正常合図を再び受信しました。","allowed_mentions":{"parse":[]}}
```

通知本文・表示名は固定です。URL、アカウント名、ホスト名、UID、check 識別子や動的置換を加えないでください。設定画面の読み返しで不一致があれば、修正してから送信側の配置へ進みます。

## 3. 送信側のユーザータイマーを配置する

check の UUID 形式の HTTPS ping URL を、対象ユーザーが次の例で非表示入力します。ping URL をコマンド引数・環境変数・履歴・リポジトリに置かないでください。Discord webhook の URL の保管先は外部サービスの integration 欄です。

```bash
(
  set +x
  set -euo pipefail
  umask 077
  secret_dir="$HOME/.config/dle-health"
  install -d -m 0700 "$secret_dir"
  # 既存の資格情報を置き換える場合は、保守の手順で先に送信を止める。
  set -o noclobber
  unset ping_url
  IFS= read -r -s -p 'Healthchecks.io UUID ping URL: ' ping_url
  printf '\n' >&2
  [[ "$ping_url" =~ ^https://hc-ping\.com/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
  printf '%s\n' "$ping_url" > "$secret_dir/ping-url"
  unset ping_url
  stat -c '%U %a %n' "$secret_dir"
  stat -c '%U %a %s %n' "$secret_dir/ping-url"
  [[ "$(stat -c '%u:%a' "$secret_dir")" == "$(id -u):700" ]]
  [[ "$(stat -c '%u:%a' "$secret_dir/ping-url")" == "$(id -u):600" ]]
  test -s "$secret_dir/ping-url"
  printf 'OK credential\n'
)
```

ディレクトリとファイルの所有者、0700・0600、ファイルの非空がそろうと `OK credential` が出ます。OK が出なければ中止してください。次に、1で照合した実運用 checkout のルートで、控えた記録先と、1で確認した実効 Node とソケットの絶対パスを入力し、ユーザーサービスとタイマーを記録先に展開します。配備元が変わった場合は、1の配備元照合からやり直します。

```bash
(
  set -euo pipefail
  umask 077
  checkout=$(pwd -P)
  IFS= read -r -p '控えた記録先の絶対パス: ' record
  [[ "$record" == /* ]]
  test -s "$record/before.txt"
  IFS= read -r -p 'Node の絶対パス: ' node_path
  IFS= read -r -p 'engine ソケットの絶対パス: ' socket_path
  test -x "$node_path"
  test -S "$socket_path"
  "$node_path" --version
  python3 - "$checkout" "$record" "$node_path" "$socket_path" <<'PYTHON'
import pathlib
import re
import sys

checkout, record, node, socket = sys.argv[1:]
name = "dle-healthy-ping.service"
source = pathlib.Path(checkout, "templates/systemd", name + ".in").read_text()
paths = {
    "@DLE_NODE@": node,
    "@DLE_HEARTBEAT@": str(pathlib.Path(checkout, "src/engine-heartbeat.ts")),
    "@DLE_SOCKET@": socket,
}

def render(match):
    token = match[0]
    path = paths[token]
    if not path.startswith("/") or re.search(r"[\x00-\x1f\x7f-\x9f]", path):
        raise SystemExit("絶対パスと制御文字を確認してください")
    path = path.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return path if token == "@DLE_NODE@" else path.replace("$", "$$")

rendered = re.sub("|".join(paths), render, source)
if re.search(r"@DLE_[A-Z_]+@", rendered):
    raise SystemExit("雛形に未置換のトークンがあります")
pathlib.Path(record, name).write_text(rendered)
PYTHON
  install -m 0600 "$checkout/templates/systemd/dle-healthy-ping.timer" "$record/"
  systemd-analyze --user --man=no verify "$record/dle-healthy-ping.service" "$record/dle-healthy-ping.timer"
  printf 'OK user unit verify\n'
  install -d "$HOME/.config/systemd/user"
  install -m 0644 "$record/dle-healthy-ping.service" "$record/dle-healthy-ping.timer" "$HOME/.config/systemd/user/"
  systemctl --user daemon-reload
  systemctl --user enable --now dle-healthy-ping.timer
  systemctl --user show dle-healthy-ping.service -p ExecStart -p LoadState
  systemctl --user show dle-healthy-ping.timer -p TimersCalendar -p TimersMonotonic \
    -p NextElapseUSecRealtime -p NextElapseUSecMonotonic
)
```

`OK user unit verify` が出なければ中止してください。配置後の出力で `LoadState=loaded`、ExecStart の argv が入力した Node・checkout の送信プログラム・入力したソケット、単調時計の初回予定がタイマー開始から約1分後、定期予定が UTC の毎時00分・30分であることを確認します。送信 unit はユーザーマネージャーからの `NODE_DEBUG`・`NODE_OPTIONS`・`NODE_TLS_REJECT_UNAUTHORIZED` を除外し、Node の標準の TLS 検証で動きます。初回の結果は `journalctl --user -u dle-healthy-ping.service -n 10` の定型診断から確認し、Healthchecks.io の新しい成功イベントと Up を照合します。出力の不一致や初回の失敗があれば次の段階へ進む前に [engine の復旧](#recovery) で切り分け、所有者が修正後に単発起動して成功を確認します。

## 4. system 側の復帰タイマーを配置する

送信側の初回成功と既存 `dle.service` の成立条件を確かめてから、所有者が対象ユーザーの Bash で、1で照合した実運用 checkout のルートから次を実行します。配備元が変わった場合は、1の配備元照合からやり直します。管理者の操作はこの配置と、保守や事故時に必要な作業です。

```bash
(
  set -euo pipefail
  recovery_uid=$(id -u)
  [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
  IFS= read -r -p '事前記録の対象 UID: ' expected_uid
  [[ "$recovery_uid" == "$expected_uid" ]]
  printf 'OK UID=%s\n' "$recovery_uid"
  recovery_units="$(pwd -P)/templates/systemd"
  recovery_service="$recovery_units/dle-user-recover@.service"
  recovery_timer="$recovery_units/dle-user-recover@.timer"
  test -s "$recovery_service"
  test -s "$recovery_timer"
  systemd-analyze --man=no verify "$recovery_service" "$recovery_timer"
  printf 'OK system unit verify\n'
  sudo install -m 0644 -o root -g root -- "$recovery_service" "$recovery_timer" /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now "dle-user-recover@${recovery_uid}.timer"
  systemctl show "dle-user-recover@${recovery_uid}.timer" \
    -p LoadState -p ActiveState -p UnitFileState -p NextElapseUSecMonotonic
)
```

UID と unit verify のどちらかの OK が出なければ中止してください。system scope の対象 UID に対する出力が `LoadState=loaded`、`ActiveState=active`、`UnitFileState=enabled` で、次回の単調時計の予定が表示されることを確認します。いずれかを確認できなければ次へ進まず原因を調べます。root 所有の配置先は次の手順で照合します。このタイマーが実行する管理者コマンドは対象の `user@UID.service` の start です。ユーザー配下のスクリプトを root で実行しません。

## 5. 配置の前後を照合する

`after.txt` に `before.txt` と同じ項目、配置したタイマーの設定値と次回予定、oneshot の実効値、Healthchecks.io の成功受理 UTC、資格情報のモード・所有者・非空を記録します。1の配備元照合で出力されたパスと SHA が今回の記録と一致し、実効値と初回送信結果が3・4の期待値どおりであることを確認します。

対象ユーザーの Bash で、記録先の展開用コピーと配置したユーザー unit の内容、タイマーの有効化 symlink の解決先を照合します。

```bash
(
  set -euo pipefail
  IFS= read -r -p '控えた記録先の絶対パス: ' record
  [[ "$record" == /* ]]
  test -s "$record/before.txt"
  user_units="$HOME/.config/systemd/user"
  for unit_name in dle-healthy-ping.service dle-healthy-ping.timer; do
    test -s "$record/$unit_name"
    cmp -s -- "$record/$unit_name" "$user_units/$unit_name"
  done
  timer_link="$user_units/timers.target.wants/dle-healthy-ping.timer"
  test -L "$timer_link"
  timer_target=$(readlink -e -- "$timer_link")
  [[ "$timer_target" == "$(realpath -e -- "$user_units")/dle-healthy-ping.timer" ]]
  sha256sum -- "$user_units/dle-healthy-ping.service" "$timer_target"
  printf 'OK user unit\n'
)
```

system 側を配置した場合は、1で照合した実運用 checkout のルートで、対象ユーザーが次の照合も行います。

```bash
(
  set -euo pipefail
  recovery_uid=$(id -u)
  [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
  IFS= read -r -p '事前記録の対象 UID: ' expected_uid
  [[ "$recovery_uid" == "$expected_uid" ]]
  printf 'OK UID=%s\n' "$recovery_uid"
  recovery_units="$(pwd -P)/templates/systemd"
  system_units=/etc/systemd/system
  for unit_name in dle-user-recover@.service dle-user-recover@.timer; do
    test -s "$recovery_units/$unit_name"
    cmp -s -- "$recovery_units/$unit_name" "$system_units/$unit_name"
    [[ "$(stat -c '%u:%g:%a' "$system_units/$unit_name")" == 0:0:644 ]]
  done
  timer_link="$system_units/timers.target.wants/dle-user-recover@${recovery_uid}.timer"
  test -L "$timer_link"
  timer_target=$(readlink -e -- "$timer_link")
  [[ "$timer_target" == "$(realpath -e -- "$system_units")/dle-user-recover@.timer" ]]
  sha256sum -- "$system_units/dle-user-recover@.service" "$timer_target"
  printf 'OK system unit\n'
)
```

必要な `OK user unit`・`OK system unit` が出ない場合や前後の記録が期待値と異なる場合は中止します。表示された unit のハッシュとタイマーの解決先を `after.txt` に追記します。両記録を比較した後は、記録先に作った展開用コピーなど、この作業で作成した一時物だけを片付けます。秘密を除いた記録と復旧手順は保持します。

<a id="recovery"></a>

## engine の復旧

通知を受けた所有者は、最初にクラウドに出ている最後の成功時刻・Down 時刻を確認し、次の順で状態を分ける。時刻と絞った状態は手元の記録先に保存する。

| 状態 | 確認手順と対応 |
| --- | --- |
| Windows／WSL の停止 | Windows の PowerShell で `wsl.exe --list --verbose`。対象が Stopped なら system timer も停止しているので、所有者が同じ PowerShell で続けて `$Distro = Read-Host '起動する WSL ディストリビューション名'`、`wsl.exe --distribution $Distro` の順で起動する。Windows に接続できない／電源断なら所有者が PC を起動できる時点まで復旧保留。running でも WSL 内で PID 1 が応答しなければ system timer の復帰対象外。別の distro を操作せず、所有者が Windows 側で状態を調べる。 |
| WSL は動作、`user@UID.service` が停止・失敗 | [対象ユーザーマネージャーの確認](#recovery-user-manager) を実行し、UID、対象の状態、次回 tick・前回結果・進行中 job を確認する。起動可能で次回 tick が表示される場合は、その起動を待てる。早い復旧が必要なら、原因を確認した所有者が同節の手動起動を実行する。マスク・start limit・依存失敗は原因と対象を是正してから所有者が再試行する。active だが user bus が無応答なら自動 start は再起動しないため、同じ start を連打せずこの状態を所有者の保守判断に渡す。 |
| user manager は稼働、`dle.service` が停止・失敗 | 対象ユーザーで `timeout 5s systemctl --user show dle.service -p ActiveState -p SubState -p Result -p MainPID` と `systemctl --user list-dependencies --all default.target`。既存の Restart が尽きた場合や明示停止は復帰 timer の対象外。配置・設定・起動競合を調べ、独立した engine がいないことと成立条件を確認後、所有者が `systemctl --user start dle.service`。start limit などは原因修正後に対象 unit の状態だけ解除する。 |
| manager と `dle.service` が active だが連続して無応答 | `systemctl --user show dle-healthy-ping.service -p Result -p ExecMainStatus` と `systemctl --user list-timers --all dle-healthy-ping.timer`。終了3は対象ソケット・Node/checkout・PID/cgroup の組と一致するか照合。PID の存在や stale ソケットだけでは正常とせず、同じ所有者が必要時に unit の単発起動 `systemctl --user start dle-healthy-ping.service` を1回行い、IPC の定型結果とクラウド受理を確認する。無応答が続く場合は自動再起動せず、所有者が unit と tmux/worker の影響を確認した上で既存サービスの保守手順を使う。PID を推測して停止したり `dle up` で二重起動したりしない。 |
| IPC は通るが合図／Discord が戻らない | 終了2は資格情報や配置、終了4は DNS・TLS・Healthchecks.io と check 設定を調べる。外部に成功があるなら Discord 統合の配信結果とチャンネルの通知設定を確認する。秘密 URL を表示したり手元の curl コマンドで再送したりせず、設定の修正後に受理・表示 Up・実メッセージを確認する。 |

<a id="recovery-user-manager"></a>

### 対象ユーザーマネージャーの確認

対象ユーザーの Bash で、事前記録の対象 UID を入力します。`OK UID` が出なければ中止してください。

```bash
(
  set -euo pipefail
  recovery_uid=$(id -u)
  [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
  IFS= read -r -p '事前記録の対象 UID: ' expected_uid
  [[ "$recovery_uid" == "$expected_uid" ]]
  printf 'OK UID=%s\n' "$recovery_uid"
  systemctl show "user@${recovery_uid}.service" -p ActiveState -p SubState -p Result -p MainPID
  systemctl list-jobs "user@${recovery_uid}.service"
  systemctl list-timers --all "dle-user-recover@${recovery_uid}.timer"
  systemctl show "dle-user-recover@${recovery_uid}.service" -p LoadState -p Result -p ExecMainStatus
)
```

`ActiveState=inactive` または `failed` なら `Result` と前回の復帰結果を調べます。復帰タイマーを配備済みであれば、`NEXT` 欄に次回時刻が出るか確認します。早い復旧が必要で原因を確認済みの場合は、所有者が次のブロックで手動起動します。新しいシェルでも対象 UID をもう一度照合します。`OK UID` が出なければ中止し、起動後の出力が `active/running` かつ `MainPID` が0以外であることを確認してください。

```bash
(
  set -euo pipefail
  recovery_uid=$(id -u)
  [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
  IFS= read -r -p '事前記録の対象 UID: ' expected_uid
  [[ "$recovery_uid" == "$expected_uid" ]]
  printf 'OK UID=%s\n' "$recovery_uid"
  sudo systemctl start "user@${recovery_uid}.service"
  systemctl show "user@${recovery_uid}.service" -p ActiveState -p SubState -p MainPID
)
```

## 保守・撤去・再開

対象ユーザーの Bash で作業します。system 側の復帰タイマーを配備している場合は、4・5の各ブロックで事前記録の対象 UID を照合します。

1. **送信を停止。** 保守のみなら `systemctl --user stop dle-healthy-ping.timer`、撤去なら `systemctl --user disable --now dle-healthy-ping.timer`。手動起動と他ホストの送信も止める。`systemctl --user show dle-healthy-ping.timer -p ActiveState -p NextElapseUSecRealtime -p NextElapseUSecMonotonic` で `ActiveState=inactive` かつ両時計の次回予定がないことを確認してから進む。
2. **実行中の oneshot の終端を確認。** `systemctl --user show dle-healthy-ping.service -p ActiveState -p SubState -p MainPID -p ControlPID` と `systemctl --user list-jobs dle-healthy-ping.service` を確認する。 `inactive` または `failed`、両 PID が0、該当 job がなく、unit の cgroup にプロセスが残らないことを確認。動作中なら期限内の終了を待つか所有者が対になる service も明示停止し再確認する。bus 不通などで終端が確認できない場合は Pause へ進まず所有者に返す。
3. **Healthchecks.io を Pause。** 送信の終端確認後に外部画面で Pause、Paused 表示を再読取り。既定の設定では Pause 中の成功 ping で Up に戻るため、順序を守る。手動 Resume 指定は遅れて着いたリクエストにも備えるもの。送信停止の確認を省略しない。
4. **復帰側を止めてから計画停止または撤去。** system 側を配備済みなら、対象ユーザーの Bash で次を実行する。UID を照合し、保守は `stop`、撤去は `disable` を入力する。`OK UID` が出なければ中止する。

   ```bash
   (
     set -euo pipefail
     recovery_uid=$(id -u)
     [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
     IFS= read -r -p '事前記録の対象 UID: ' expected_uid
     [[ "$recovery_uid" == "$expected_uid" ]]
     printf 'OK UID=%s\n' "$recovery_uid"
     IFS= read -r -p '保守なら stop、撤去なら disable: ' action
     case "$action" in
       stop) sudo systemctl stop "dle-user-recover@${recovery_uid}.timer" ;;
       disable) sudo systemctl disable --now "dle-user-recover@${recovery_uid}.timer" ;;
       *) exit 1 ;;
     esac
     systemctl show "dle-user-recover@${recovery_uid}.timer" -p ActiveState -p NextElapseUSecMonotonic
     systemctl show "dle-user-recover@${recovery_uid}.service" -p ActiveState -p MainPID -p ControlPID
     systemctl list-jobs "dle-user-recover@${recovery_uid}.service" "user@${recovery_uid}.service"
   )
   ```

   タイマーが `inactive` で次回予定がなく、対の oneshot が `inactive` または `failed` で両 PID が0、表示に該当 job がないことを確認してから計画した WSL／user manager の保守へ進む。撤去の場合は記録した配備物だけ削除または原状回復する。両 scope の daemon-reload 後に、導入時に新設した unit は `LoadState=not-found`、有効化 symlink は消えていることを確認する。既存物を戻した場合はそのファイルのサイズ・モード・ハッシュと symlink の解決先が導入前記録に一致することを確認する。不一致があれば撤去完了にせず原因を調べる。専用 check、専用 integration、専用 Discord webhook を廃止し、専用 credential を回収する。既存 `dle.service`・linger・共有 webhook を変更していた項目があれば導入前記録と照合して所有者が戻す。

5. **再開（保守時）。** WSL と既存 `dle.service` を正常に戻し、必要なら同じ checkout から unit を再展開・verify する。外部画面で明示 Resume してから `systemctl --user start dle-healthy-ping.timer` を実行し、新しい成功イベントと Up を確認する。system 側を配備済みなら、その後に次を実行する。`OK UID` が出なければ中止する。

   ```bash
   (
     set -euo pipefail
     recovery_uid=$(id -u)
     [[ "$recovery_uid" =~ ^[1-9][0-9]*$ ]]
     IFS= read -r -p '事前記録の対象 UID: ' expected_uid
     [[ "$recovery_uid" == "$expected_uid" ]]
     printf 'OK UID=%s\n' "$recovery_uid"
     sudo systemctl start "dle-user-recover@${recovery_uid}.timer"
     systemctl show "dle-user-recover@${recovery_uid}.timer" -p ActiveState -p NextElapseUSecMonotonic
   )
   ```

   system タイマーの出力が `ActiveState=active` かつ次回予定が表示されることを確認する。必要な成功や予定を確認できなければ監視再開扱いにしない。Pause 前の in-flight 通知が Discord に残る可能性は、Healthchecks.io の配信時刻と照合する。 [Healthchecks.io Pause と Resume](https://healthchecks.io/docs/api/#pause-monitoring-of-a-check)

## 更新

CLI checkout と Claude plugin は別の配布物です。plugin は[プラグインのリリース手順](plugin-release.md)に従う公開版が出た後に更新します。ローカルのインストール情報で版が選んだ公開版と一致し、installPath がその版を指すことを確認します。配布元と installPath の送信コード・unit・代表の skill/bin の各ファイルについて、二つの絶対パスを `stat -c '%s %n'` と `sha256sum` の引数に渡します。各ペアでサイズが非0で一致し、ハッシュも一致したら更新の照合は完了です。版・パス・ファイルが不明または不一致なら中止してください。

実運用 checkout を更新する場合は、所有者が保守手順の順序で監視を止めてから更新します。systemd で動かす engine の計画再起動は、対象ユーザーの `dle.service` を使います。1の事前確認で稼働時刻・新しい MainPID・対象ソケットを読み、配備元照合で更新後の checkout と稼働版の一致を確認します。unit を再展開した場合は、5のファイル照合で配備物を確認します。必要な OK が出ない場合は中止し、照合が済んだら保守手順の順序で明示 Resume、新しい成功、復帰タイマーを確認します。

### 自動反映

worker の `harness-merge` がマージに成功した直後に、実運用 checkout を更新して engine を再起動できます。既定は無効で、`config.json` に実運用 checkout を書くと有効になります。

```json
{ "selfUpdate": { "checkout": "~/discord-loop-engine", "service": "dle.service", "branch": "main" } }
```

`service`（既定 `dle.service`）と `branch`（既定 `main`）は省略できます。`checkout` は絶対パスか `~/` 始まりで書きます。

動作:

1. マージした PR が `branch` 向けで、マージしたリポジトリが `checkout` の `origin` と同じときだけ、バックグラウンドで反映ジョブを始めます（それ以外は何もしません）。
2. checkout が `branch` にいて、追跡ファイルに未コミットの変更が無く、`origin` へ fast-forward できるときだけ進めます（未追跡ファイルは数えません）。満たさないときは反映せず Discord に知らせます。
3. `package.json` か `package-lock.json` が変わっていれば `npm ci --omit=dev` を実行します。失敗したら元のコミットに戻し、再起動せずに知らせます。
4. `systemctl --user restart <service>` で engine だけを再起動します。`dle up` や tmux は使いません。
5. 新しい MainPID の engine が CLI の hello に welcome を返し、10 秒後も同じ状態であることを確かめます。確かめられなければ元のコミットに戻して再起動し直し、知らせます。
6. 成功したら「どのコミットからどのコミットへ」を知らせます。plugin の版が上がっていれば、plugin の更新と `dle restart` が必要なことも添えます（plugin は自動では更新しません）。

影響範囲: 止まるのは engine だけです。停止から再接続までの数秒〜15 秒ほど、Discord の受信・投稿と台帳ツールが止まり、channel は 5 秒おきに繋ぎ直します。窓口と worker の tmux セッションは残ります。この前提のため、`KillMode=process` の配備でだけ有効にしてください。

限界:

- GitHub の画面でマージした分は拾いません（`harness-merge` の成功直後だけ）。
- 動いているのは plugin 側の `harness-merge` です。plugin を更新するまで、新しい版の機能は働きません。
- 通知は engine 経由です。再起動後に戻しても応答しないときは engine 経由では届かないため、webhook（設定時）と上記の死活監視の途絶通知に任せます。
- 反映ジョブの記録は `~/.discord-loop-engine/self-update.log` にあります。
- 自動反映では死活監視（Healthchecks）を止めません。再起動は数十秒で終わり、Grace の範囲に収まります。手動で更新するときは、上の手順どおり監視を止めてから行ってください。
