# 本番接続と有効化の条件

2026-12-16 JST。対象は Floorp-Projects/Floorp の有効化後の新規 Issue。
開始ラベル不要。日次件数の制限は置かない。同時作業は 1 件。人間の担当済み、
対象外、重複、機密の疑い、資料不足、停止中の案件を自動修正に回さない。
失敗時の同一条件での再試行や追加購入は許可しない。

## GitHub

[Floorp Steward のインストール](https://github.com/organizations/Floorp-Projects/settings/installations/100000001)
で対象 1 リポジトリを確認。App ID 1000001。Contents と Pull requests は
読み書き、Issues、Metadata、Actions、Checks、Commit statuses は読み取り。
管理、ワークフロー編集、秘密情報の読み取りは付与しない。
権限はリポジトリ単位。ブランチの制限は別途、書き込み側で強制する。 許可対象は
steward/番号 のみ。既定ブランチへの直接反映、強制更新、
マージ、リリースは禁止。自動返信は開始しない。

署名用の PEM は VPS の /etc/floorp-steward/github-app.pem に root
専用で配置する。 Webhook 受信、作業環境、Devin、管理画面には渡さない。
steward-github-check.service は起動時だけ署名し、対象登録と権限を照合する。
確認用の短期認証は metadata 読み取りだけに絞り、終了時に失効させる。
権限確認のみでは投稿・ブランチ作成の実証にならない。

    sudo systemctl start steward-github-check.service
    systemctl show steward-github-check.service -p Result -p ExecMainStatus

## 自動着手・正式 QA

- GitHub の原本と独立した審査を照合し、審査元の記録を opening_journal.ts
  で保持する。機密判定ポリシーと審査元がない間は未分類のままにする。
- Floorp Projects の既存 Teams 契約を使用。ログイン状態だけで利用可能量を
  判断しない。残量・追加課金の有無を取得できない間は処理を開始しない。
- [#3312](https://github.com/Floorp-Projects/Floorp/pull/3312) は未マージ。 main
  で pr_qa_candidate.yml、agentic_qa_pr.yml、agentic_qa.yml が未確認。
  試行結果だけで正式合格にしない。必須 CI、対象 SHA、OS 別結果と証拠、
  回帰試験、独立レビューを照合する。正式 QA 不在時は検証保留とする。
- 一度限りの公開試験は Issue、専用ブランチ、下書き PR 各 1 件。
  使用前に外部結果と台帳を再照合する。既存テスト #3319〜3321 は再利用しない。

## ほかの専用接続

| 接続       | 確認済み                                                                                                | 有効化に必要な設定                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Jira       | example-steward.atlassian.net、要件は KAN-153〜161                                                      | 案件作成先のプロジェクト、種類、遷移、専用サービスアカウント                                                     |
| Confluence | [要件 v1.0](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000001) は FI、space ID 100001 | 調査ページ作成先の親ページ、閲覧範囲、専用アカウント。要件ページ自体は変更しない                                 |
| Discord    | 旧 Bot は継続                                                                                           | 専用アプリ、サーバー、テスト用チャンネル、停止指示用チャンネル、承認ロール、旧側との排他確認                     |
| Workspace  | floorp.app、openid email、/auth/callback                                                                | 管理画面専用の HTTPS オリジン、社内 OAuth クライアント、所属照合と権限台帳。受信専用ホストへ画面を追加公開しない |

既存の個人認証や旧 Bot の認証は流用しない。専用接続の準備と投稿許可は別に扱う。
設定値の受け渡しにチャットや Git を使わない。

### 2026-12-16 の鍵更新記録

VPS で新鍵の公開フィンガープリントを GitHub と照合し、root 所有の 0600 で配置。
旧鍵の失効前と失効後に steward-github-check.service がそれぞれ正常終了した。
対象は Floorp-Projects/Floorp の 1 件。試験用の短期認証は各回で失効させた。
GitHub 上の登録鍵は新鍵 1 件。Windows のダウンロード先に今回の鍵は残していない。
受信サービス、受信ソケット、監視タイマーは稼働を継続し、/readyz は 204。
この試験ではリポジトリへの書き込みを行っていない。#3312 は別途対応する。
