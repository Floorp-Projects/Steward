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
終端は配置先に合わせる。 GitHub App の購読は Issues、配信形式は
application/json。受信 URL は https://steward.floorp.app/hooks/github を想定。
Caddyfile は単独ホスト用の例。既存リバースプロキシに重ねて起動しない。

```sh
umask 077
op run --env-file=deploy/receiver.env.tpl -- deno task receive
```

受信専用。署名・インストール ID を検証し、新規 Issue
番号と担当有無を永続化する。本文や署名は保存しない。 分類待ちは
Queue.awaitingClassification()、独立した分類判定の反映は
Queue.classify()。分類器の実接続までは保留する。 ローカルの /healthz
はプロセス応答のみを示す。デモ管理画面のポートは公開しない。 Webhook 失敗は
GitHub 側の配信履歴から再送する。停止時は先に受信先を無効化し、DB を維持する。
