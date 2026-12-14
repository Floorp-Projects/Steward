# 接続情報の設定

1Password の専用保管庫 Steward
に下表の項目を作成する。項目名はひな形と一致させる。
共有URLやパスワードはチャット・Git・Issueに貼らない。運用ホストの既存の秘密管理機能を利用する場合も、用途ごとに分離する。

| 項目       | フィールド                      | 使用場所                   |
| ---------- | ------------------------------- | -------------------------- |
| Production | hostname, username, port        | 配置先への SSH             |
| NodeRED    | hostname, username, port        | 旧環境への読み取り専用 SSH |
| GitHub App | webhook secret, installation id | 受信プロセス専用           |

## SSH

管理用端末で 1Password SSH Agent と op CLI を有効化する。 秘密鍵は Agent
が保持し、対応する公開鍵だけを ~/.ssh/steward-prod.pub と
~/.ssh/steward-legacy.pub に配置する。 接続先のホスト鍵は VPS
管理画面など別経路で確認し、known_hosts に登録しておく。 SSH
設定は管理者が確認したホスト名、ユーザー名、ポート番号だけから作る。外部入力を使わない。

```sh
umask 077
op inject -i deploy/ssh.conf.tpl -o ~/.ssh/steward.conf
ssh -F ~/.ssh/steward.conf steward-prod
```

生成ファイルには接続先情報が含まれる。公開しない。 旧環境は steward-legacy
を使用。フローの調査には必要なタブだけをエクスポートし、埋め込みトークン・内部
URL・個人情報を除く。認証情報ファイルは取り込まない。 端末での op
ログインはクラウド作業環境に伝播しない。クラウドから直接操作する場合には別途アクセス設定が必要。

## 受信サービス

本番用ホストで Deno 2.9.4 と 1Password CLI を利用する。プロセス管理と TLS
終端は配置先に合わせる。 GitHub App の対象は Issues と報告者の回答を扱う Issue
comments。配信形式は application/json。受信 URL は
https://steward.ex.invalid/hooks/github を想定。 Caddyfile
は単独ホスト用の例。既存リバースプロキシに重ねて起動しない。

```sh
umask 077
op run --env-file=deploy/receiver.env.tpl -- deno task receive
```

## 受付と再照合

この段階で動くのは受信と、運用担当者が実行する分類まで。常駐ワーカー・外部投稿・旧
Bot の切り替えは自動では開始しない。 受信プロセスは `127.0.0.1:8788`
に限定する。管理画面や確認用 CLI を公開しない。

- `POST /hooks/github` は本文の署名、インストール ID、リポジトリ、Issue
  番号・状態・更新時刻を検証する。 本文の読み取り上限は 1 MiB、10
  秒。プロキシ側にも独自の制限がある。 受付に必要な番号、配信
  ID、状態、担当有無、時刻、変更種別とローカルの版を保存する。 Issue
  本文、署名、個人名は受付台帳に保存しない。
- `opened`
  は新規受付。`edited`、`closed`、`reopened`、`assigned`、`unassigned`、
  `deleted`、`transferred`
  は再確認のきっかけにする。新規受付より先に届いた変更は記録だけ残す。 受信版は
  Issue ごとに管理し、配信 ID から前後関係を推定しない。
- `issue_comment`
  は報告者と当該試行の照合に必要な識別子、時刻と版を保存する。編集・削除で古い回答や質問を無効化する。本人が書いた新着コメントだけで作業を再開しない。運用側から
  `q.github.answers.list()` の候補ごとに `reviewAnswer`
  を呼び出し、質問、回答、現在の担当、報告者、分類と内容の対応を確かめる。実際の購読と内容判定は未検証。
- 自分の開閉通知は `confirmOwnTransition` で署名通知の
  Bot、操作の受領、最新の状態変更イベント、現在の Issue
  を照合する。実際のイベント台帳は未接続。人間の Close を Bot
  の判断だけで再開しない。送信結果が不明なまま承認を作り直して再投稿しない。
- 受信成功は 202、重複・対象外は
  204。署名や宛先の不一致、本文の形式・上限・時間違反は 4xx。 DB
  を更新できなければ 503。配信失敗は原因を確認し、GitHub 側の記録から再送する。
- `GET /healthz` はプロセス応答、`GET /readyz`
  は受付台帳を読めることを示す。書込成功や
  外部サービスの正常性は判定しない。通常は 204、台帳の読取失敗は
  503。どちらもローカル専用。
- 稼働中の案件への変更は同じ DB に停止予定を残す。作業側が `Worker.recover`
  または `Supervisor.tick`
  で停止を処理する。別プロセスへの即時中断は保証しない。
  終了・削除確認までは次の作業を始めない。未照合の間は当該案件の新規配信と画面表示を止める。

### 自動審査と内容の再確認

受信サービス単体は自動審査を開始しない。`reviewOpenings`
は運転中に最初の新着をページ単位で確認する。
判定元が毎回、現在の完全な内容、受信版、対象、担当状況を照合し、同じ内容を指す判定記録とダイジェストを返す必要がある。
機密扱いの記録は `q.github.privateHandoffs`
で担当者が確認する。この参照だけでは引き継ぎ先の受領を証明できない。
実際の分類元と非公開の引き継ぎ先は未接続。

自動審査の通過後も着手前と配信準備・送信前に `readOpening` で内容を再確認する。
同じ更新秒でも内容や判断が変われば再照合に回す。取得不能なら新規操作を進めない。
外部で確定済みの可能性があれば、承認を取り下げた後も保存済みの同じ操作を読み取りで照合する。
送信直前の確認と外部での処理の間に変更が起こる可能性は残る。

### 担当者の確認

受信サービスと同じ作業ディレクトリの既存 `steward.sqlite` を使う。 新規 DB
は受信側が作成する。旧版は事前にバックアップし、先に新しい受信側で初期化する。
旧分類待ちは `legacy` として引き継ぐ。旧版の処理と並行して同一 DB を操作しない。
CLI の実行権と DB の読書き権は分類担当者に限る。監査上の主体は共通の
`local/intake` で、 個人ごとの操作主体はホスト側の実行記録と突き合わせる。

以下は承認済みの検証先で使うコマンド例。山括弧の部分は対象の値に置き換える。
`list` は Issue 番号順で最大 100 件。続きは `list` の後に `next`
の番号を指定する。 機密の疑いがあれば、外部照会の前に `quarantine` で隔離する。

```sh
deno run --cached-only --no-prompt --deny-net --allow-read=./steward.sqlite --allow-write=./steward.sqlite review_intake.ts list
deno run --cached-only --no-prompt --deny-net --allow-read=./steward.sqlite --allow-write=./steward.sqlite review_intake.ts quarantine <issue> <revision>
```

通常案件は担当者が原本と内容を確認してから `inspect` で現況を取得する。 `accept`
には確認時に表示された `ref` をそのまま渡す。これらの二操作だけが
`api.github.com` 上の公開 Floorp Issue を認証なしで GET
する。転送先には接続しない。
本文を含み得るレスポンスはメモリ内で処理し、番号、開閉、担当有無、更新時刻、投稿者種別だけを照合する。
`ref` は公開情報と受信版の比較用。内容の機密判定や本人認証は行わない。

```sh
deno run --cached-only --no-prompt --allow-net=api.github.com:443 --allow-read=./steward.sqlite --allow-write=./steward.sqlite review_intake.ts inspect <issue>
deno run --cached-only --no-prompt --allow-net=api.github.com:443 --allow-read=./steward.sqlite --allow-write=./steward.sqlite review_intake.ts accept <ref>
```

| 結果                  | 扱い                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `queued`              | 未担当・未解決を確認し着手待ち。作業開始は別プロセス                                       |
| `assigned` / `closed` | 人間の担当または完了を優先。自動着手しない                                                 |
| `held`                | 仕様判断、利用枠、回答・QA・レビューなど元の待機条件を維持                                 |
| `security`            | 通常の配信と管理画面から隔離し、未送信予約を撤回。既送信の撤回や過去の記録の消去は行わない |
| `stale`               | 受信版や現況の相違、緊急停止、再開根拠の不足、移管・削除を確認。古い判断を使い回さない     |
| `stopping`            | 環境の終了確認後に改めて照合。機密隔離だけは終了前にも確定可能                             |
| `github` / `database` | HTTP エラー、通信・権限・データ形式、DB の配置と初期化を確認。受信待ちを維持               |

### 停止と復旧

新規受信を止めた後、受信プロセスに SIGTERM（Windows は
SIGINT）を送ると受付を終了し、 処理中の要求の終了後に DB
を閉じる。再開時には同じ DB を使い、保留一覧と配信履歴を照合する。
閉じた案件の再開には明示的な再開通知と現在の open
状態が必要。欠落時は通知の再送で確認する。
未確認の送信を新規予約として作り直さない。切り戻しで旧版を使う場合は、
新版の保留情報を解釈できないため、旧版での作業開始・配信を止めたまま差分を確認する。
本番運転前に実際の署名付き配送、時刻の前後関係、API 制限、DB
復元、プロセス停止と 旧 Bot の排他を別途確認する。

### 作業環境の管理契約

`WorkspaceManager` と `ManagedSandbox` は実行用の一覧と削除用の照合を分離する。
空の一覧だけで新規の確保を認めず、管理側の
`ready`、台帳、対象世代、実効設定を確認する。 失効した環境は実行せず、`cleanup`
で対象の残存を照合する。 管理側が応答を失っても `accessRevoked`
を維持する。制限値と測定結果が不明なら実行を止める。
試験の管理通信は代替実装。運用上はホスト側の実ドライバー、独立して動作する時間・資源制限、管理通信の期限と本人確認、再起動時の失効記録と削除証明の照合が必要。
