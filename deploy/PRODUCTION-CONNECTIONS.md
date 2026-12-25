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
  判断しない。ACP は利用者指定で残量確認による停止の対象外。追加購入は行わない。
- [#3312](https://github.com/Floorp-Projects/Floorp/pull/3312)
  はマージ済み。main の pr_qa_candidate.yml、agentic_qa_pr.yml、agentic_qa.yml
  を照合する。 試行結果だけで正式合格にしない。必須 CI、対象 SHA、OS
  別結果と証拠、 回帰試験、独立レビューを照合する。正式 QA
  不在時は検証保留とする。
- 一度限りの公開試験は Issue、専用ブランチ、下書き PR 各 1 件。 #3323 と #3324
  で実施済み。送信済みの記録は消さず再利用しない。

## ほかの専用接続

| 接続       | 確認済み                                                                                                | 有効化に必要な設定                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Jira       | example-steward.atlassian.net、要件は KAN-153〜161                                                      | 案件作成先のプロジェクト、種類、遷移、専用サービスアカウント                                                     |
| Confluence | [要件 v1.0](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000001) は FI、space ID 100001 | 調査ページ作成先の親ページ、閲覧範囲、専用アカウント。要件ページ自体は変更しない                                 |
| Discord    | 既存 Bot アカウントを継承                                                                               | 旧処理の停止確認、サーバー、テスト用チャンネル、停止指示用チャンネル、承認ロール、旧側との排他確認               |
| Workspace  | floorp.app、openid email、/auth/callback                                                                | 管理画面専用の HTTPS オリジン、社内 OAuth クライアント、所属照合と権限台帳。受信専用ホストへ画面を追加公開しない |

個人認証は流用しない。Discord は旧処理の停止と未処理分の照合が済むまで Gateway
接続・投稿を開始しない。専用接続の準備と投稿許可は別に扱う。
設定値の受け渡しにチャットや Git を使わない。

### 2026-12-16 の鍵更新記録

VPS で新鍵の公開フィンガープリントを GitHub と照合し、root 所有の 0600 で配置。
旧鍵の失効前と失効後に steward-github-check.service がそれぞれ正常終了した。
対象は Floorp-Projects/Floorp の 1 件。試験用の短期認証は各回で失効させた。
GitHub 上の登録鍵は新鍵 1 件。Windows のダウンロード先に今回の鍵は残していない。
受信サービス、受信ソケット、監視タイマーは稼働を継続し、/readyz は 204。
この試験ではリポジトリへの書き込みを行っていない。#3312 は別途対応する。

## 2026-12-16 の実接続試験

[Issue #3323](https://github.com/Floorp-Projects/Floorp/issues/3323) の作成後、
運用者が番号と作成日時を指定して trial_run.py を起動した。署名済みの受信記録と
公開本文を照合した。実際の Devin ACP に保存値復元の演算子を提案させ、
許可済みの候補だけを gVisor で評価した。修正前は 8 ケース中 3 件失敗。 修正後は
8 件成功。Windows の Node.js と VPS の Deno でもファイルを検証した。
本人確認や契約枠の実装を省略して一般案件に流用してはならない。

最初の公開処理は systemd の保存先の別名で停止した。送信記録、ブランチ、 PR
がないことを照合し、同一ディレクトリの確認を samefile に修正した。
同じ修正結果を使って公開処理だけを再開した。再推論はしていない。

[下書き PR #3324](https://github.com/Floorp-Projects/Floorp/pull/3324) は
floorp-steward[bot] が作成。対象は steward-trial/restore.test.mjs のみ。
差分を確認後、両方を閉じ、専用ブランチを削除した。マージなし。 正式製品 QA
は保留。試験では単一の合成変更の内容を事前に固定した。
一般の修正に必要な独立審査や変更と同時に条件を確認する書き込み処理は未検証。

- 基点 75613230427aac4c6c474c4877780596c5ac3b24
- 対象 a7a8c8327a1ce384404d71c6e309429f6547bcf4
- 公開後に review_patch.py で基点に差分を再適用し、対象ファイルとツリー
  2716e57184d960e2f496d7d58937c0be44738def の一致を確認した。
  省略取得したミラーは不可。実際の比較にはファイルの実体を含む浅い履歴を使用した。

## 自動照合

steward-opening-watch.timer が 1 分間隔で起動する。設定ファイル
/etc/floorp-steward/opening-watch.conf の STEWARD_ACTIVATED_AT は
2026-12-16T07:24:51Z。再起動・再配置で上書きしない。 受信 DB
を読み取り専用で開き、署名付き新規通知に対応する公開原本を 2 回検査する。
同一秒の編集も照合対象。結果の格納先は
/var/lib/steward-opening-watch/observations.sqlite。 本文は保持せず、失敗時は 15
分待って再照会する。停止する場合は sudo systemctl disable --now
steward-opening-watch.timer を実行する。
この監視は分類承認や外部送信を行わない。受信と 5 分ごとの死活監視は独立する。

## 専用接続の事前確認

秘密値をリポジトリに置かない。専用実行環境で deno task check-connections
を使用する。 設定値はすべて STEWARD_
で始まる環境変数。未設定や照合失敗の場合は終了値 1。
他の接続も最後まで検査する。実際の外部投稿、履歴の読み出し、OAuth
ログインは行わない。

| 対象      | 変数名の STEWARD_ より後の部分                                                                                                     | 確認範囲                                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discord   | DISCORD_BOT_ID、DISCORD_GUILD、DISCORD_CHANNEL、DISCORD_EMERGENCY、DISCORD_TOKEN                                                   | Bot 本人と同一サーバー内の別々のチャンネル。書き込み権限と停止ロールは別途確認                                                                               |
| Atlassian | ATLASSIAN_ACCOUNT、ATLASSIAN_EMAIL、ATLASSIAN_TOKEN、ATLASSIAN_ROUTE、JIRA_PROJECT、JIRA_TYPE、CONFLUENCE_SPACE、CONFLUENCE_PARENT | Jira のプロジェクト・課題タイプは数値 ID。専用アカウントと作成・コメント権限、親ページの所属と閲覧を確認。削除権限がないことも確認。ルートは cloud ID のみ。 |
| Workspace | GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、DASHBOARD_ORIGIN                                                                           | 設定形式と公開署名鍵のみ。実利用は社内 OAuth、ログイン、所属・権限照合と公開経路の確認後                                                                     |

### Atlassian の運用

STEWARD_ATLASSIAN_ROUTE は Floorp の cloud ID
`00000000-0000-4000-8000-000000000001` を指定する。 Jira と Confluence
は個別に結果を表示する。親ページの閲覧成功はページの作成権限を保証しない。 API
は https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/ と
https://api.atlassian.com/ex/confluence/{cloudId}/wiki/api/v2/ に限定する。
サイト URL は人間向けのリンクに使用する。401 時も接続先は切り替えない。
製品ごとにトークンを分ける場合は STEWARD_CONFLUENCE_TOKEN を追加する。

現行のスコープ付きトークンは 2027-12-16 失効。2027-11-16 を目安に再発行し、
接続確認後に旧トークンを失効させる。作成権限が不足するときは対象プロジェクトの
ロールとスペース権限を確認し、課題削除権限は付与しない。

## 2026-12-16 22:06 JST の VPS 確認

- Google は `https://steward.ex.invalid/auth/callback` で実際にコードを交換し、
  署名、宛先、nonce、有効期限、確認済みメール、floorp.app 所属を検証した。
  ブラウザへの復帰も確認した。一時経路と確認プロセスは撤去済み。
  管理画面のログイン権限は付与していない。管理画面本体の操作には別途権限台帳が必要。
- 実ブラウザでフォームの送信元が失われた問題は、確認ページの Referrer-Policy を
  origin に変更して解消。VPS では一時プロキシで適用し、6e9eacc
  でソースにも反映した。 送信元 null は引き続き拒否する。
- VPS から Discord Bot 本人、Jira アカウント、KAN の閲覧・作成・コメント権限と
  削除権限なしを照合。Discord への投稿と Jira 課題作成は行っていない。
- Confluence は FI と要件ページの閲覧に成功。
  [試験ページ](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000002)
  は VPS から作成し第 1 版と編集後の第 2 版を読み戻した。今回の再確認でも第 2
  版。
- 受信サービスの healthz と readyz はともに 204。受信記録の整合性確認と 新規
  Issue 監視は正常終了。常駐の受信版は変更していない。
- 6e9eacc の合成試験 50 件が VPS の外部通信なしの一時環境で成功。 対象は
  service_delivery、discord_creation、workspace_dashboard、workspace_google、
  workspace_identity、integration_check、deploy/google_smoke、deploy/wiki_smoke
  の各テスト。 署名付き受信、追跡、スレッド、PR、応答喪失後の再起動を含む。
  この時点では実サービス全体を 1 案件で通す試験と正式製品 QA は未実施。

## 2026-12-16 の追加承認分・実サービス連携試験

[Issue #3327](https://github.com/Floorp-Projects/Floorp/issues/3327) で VPS
の署名付き受領と公開原本を照合後、運用者が専用の試験処理を起動した。 実際の
Devin ACP には固定した合成例だけを渡した。修正前の失敗、修正後の 8
ケース成功を確認。Bot が
[下書き PR #3328](https://github.com/Floorp-Projects/Floorp/pull/3328)
を作成した。差分は steward-trial/restore.test.mjs の追加のみ。 基点は
`3695858213785112b42731ddf723347f206b9649`、 対象は
`903044af0a98756767fa3d1a28c01559442869cb`。

同じ下書きの作成者・基点・対象・変更件数を VPS
上で照合してから、以下を作成し読み戻した。

- [KAN-163](https://example-steward.atlassian.net/browse/KAN-163)
  と関連先を示すコメント 1 件。 KAN
  のタスクは作成用メタデータで照合した。最初のプロジェクト照合で停止した時点では未送信。
- [FI の記録](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000003)
  は 試験ページ 10000002 の直接の子ページ。要件定義は変更していない。
- [Discord 試験通知](https://discord.com/channels/1000000000000000001/1000000000000000002/1000000000000000003)
  は指定テキストチャンネルへの 1 件。旧 Bot
  の停止状態を問わず許可された単発投稿。 常駐
  Gateway、権限移譲、緊急停止チャンネルは対象外。

確認後に Issue と PR を閉じ、専用ブランチを削除。マージなし。
受信データベースは受領記録 2 件、最終状態 closed、対象のジョブ 0 件。
前回の記録は維持し、公開処理は steward-publish-linked、外部連携は
steward-linked-3327 に送信記録を分けた。試験枠は消費済み。
送信済み記録の削除や同一試験の再実行は禁止。

linked_trial.py と linked_check.ts はこの試験専用。通常案件に対する常駐の
自動起動・独立レビュー・正式製品 QA
や、各外部サービス間の自動復旧を実証するものではない。 Google
ログインは別途確認済みで、今回の実行には管理画面を使用していない。

## 2026-12-16 22時30分07秒 JST 以降の自動運転

署名付きの初回 opened を steward-opening-watch.timer で照合し、
steward-auto.timer が前回終了の約 35 秒後に次の 1 件を確認する。 開始時刻は
/etc/floorp-steward/automatic-since に UTC で固定。 外部連携用の systemd
暗号化資格情報は root 所有 0600。
ホスト鍵と同じディスクを取得された場合の保護には別途ディスク暗号化が必要。

| 受入条件             | 実装と証拠                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 未担当の新規案件のみ | auto/ledger.py と policy.py で受信記録、公開内容、変更・重複・担当状態を照合。変更時は保留                                |
| 実装と独立レビュー   | auto/worker.py と boundary.py で Devin ACP の別セッションを使用。隔離環境で修正前に成功と失敗の両方、修正後に全成功を要求 |
| 公開範囲             | auto/delivery.py で main の固定 SHA と全対象ファイルの差分を確認し、専用ブランチと下書きだけを作成。正式 QA は別工程      |
| 再送防止             | auto/worker_test.py で応答消失、中断、重複、停止、レビュー拒否を検証。送信結果不明時は照合待ち                            |
| 連携                 | 分類通過後に KAN と FI を作成。下書き確認後に Discord と Jira コメントを読み戻す                                          |

対象は browser-features または libs 配下の単独で評価できる TS、JS、MJS
モジュールの局所修正。正式製品 QA の承認、
自動マージは対象外。管理画面の通常キューと自動運転の台帳は別管理。

[試験 #3330](https://github.com/Floorp-Projects/Floorp/issues/3330)
ではソース照合と比較 URL の修正を途中で反映し、タイマーが再開した。 10 件中 5
件失敗から全成功となり、
[下書き #3331](https://github.com/Floorp-Projects/Floorp/pull/3331)
を確認。両方を閉じ、専用ブランチを削除。マージなし。
[KAN-164](https://example-steward.atlassian.net/browse/KAN-164)、
[FI](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000004)、
[Discord](https://discord.com/channels/1000000000000000001/1000000000000000002/1000000000000000004)
に証跡を残した。試験後、仮想演習を保留する通常判定に変更。
最終版での新規実案件の無介入完走は未確認。

停止時は sudo touch /etc/floorp-steward/automatic-stop を実行し、 sudo systemctl
stop steward-auto.timer で新規起動を止める。
実行中の外部処理の完了を確認する。/var/lib/steward-auto/work.sqlite の cases と
events を読み取り専用で確認し、interrupted や held の場合は
外部の受領記録と照合する。再送目的で台帳を削除しない。
停止理由の解消と照合後に停止ファイルを外し、タイマーを開始する。

## 複数ファイル対応と旧ゲート #3312 の移行記録

- 固定のファイル数上限は設けない。候補一覧は検索順位の上位 300 件。
  依存先を含むソース合計は 64,000 バイト、各 ACP 入力は 96,000 バイト以内。
  ユニットの実行時間は最大 40 分。上限を超えたら部分公開せず保留する。
- auto/linked_modules.py は同じ base の相対 import を辿り、読み取り専用の
  呼出元を含めて隔離環境で実行する。循環、曖昧な解決、外部依存は保留。 gBrowser
  のタブ状態と Services.prefs の読み出しは合成データで代用する。
  変更前の再現、対照例、変更後の全件合格、変更単位の差し戻しでの再現を
  要求する。変更全体を別セッションでレビューし、比較結果の全パスと 各 blob
  を照合してから専用ブランチを作成する。
- Windows では python -I -B deploy/auto/linked_test.py を使用する。 VPS
  では同じファイルに --sandbox を指定する。合成 5 ファイルと
  読み取り専用の呼出元を用い、各ファイルを元に戻したときの失敗を検証する。
- 既存案件の例外は #2825 の指定スナップショットだけ。pwa_firefox_check.py
  で実測した変更前後の結果、CSS、所有側の TSX、候補のハッシュを確認する。 受信
  Webhook
  の記録は作らない。同一案件の再起動は行わない。初回の入力欄ドラッグ設定の不一致に限り、送信記録を保存し、変更案の修正から一度だけ再開した。
  通常の新規案件では任意の CSS や TSX の変更は許可しない。
- 正式 QA の観測ではコミット別のステータス履歴で発行者を確認し、 ワークフロー
  ID、main の SHA、試行番号、各 OS、証拠検証、独立レビューを 照合する。shadow
  の成功を正式合格として記録しない。
- #3363 以前の auto/browser_qa.py は空き時間に最短 5 分ごと、公開時にも #3312 と
  main のワークフロー 5 件を照合した。確認した版は
  37451f66f14cfb775ab8a68af6dedb1bddff3345。
  定義が変わった場合は再レビューする。一致したら新規の下書きタイトルに [QA
  trial] を付け、既存の PR イベントでブラウザ試験を起動する。 既存 PR
  の書き換えやリリースの起動は行わない。
- work.sqlite の browser_checks は issue=0 に移行状況、各案件に観測時刻と
  試行番号、未完了ジョブを保存する。現在の PR と head、base、リポジトリ、
  Actions 実行の対応を確認する。Linux、Windows、macOS の試験、
  製品コホート、ランナーを照合する。trial、shadow、成功ステータス単独は
  正式合格にならない。古い観測や取得失敗も合格に使わない。
- 旧ゲートの正式判定には、対象 PR、base、head と変更一覧に対応する Mira
  の署名付き静的監査が必要。試験結果で代替しない。 #3312
  の手順にある監査、専用環境、手動確認、独立した証跡承認は別途必要。
  判定の代行、保護設定の解除、正式合格への自動昇格は行わない。 参考
  [QA 手順](https://github.com/Floorp-Projects/Floorp/blob/37451f66f14cfb775ab8a68af6dedb1bddff3345/tools/agentic_qa/README.md)。
- VPS の読み取り専用観測で 49801569491 の macOS と集計の欠落、 49801569292 の
  macOS Native Runtime の未達を検出した。 実案件での複数変更公開と正式 QA
  完走の証拠は未取得。

## #2825 の実案件と QA 台帳

- [下書き #3362](https://github.com/Floorp-Projects/Floorp/pull/3362) の初版は
  d98feccf2ad22f9f67fa71600752feeaa3b56624。Firefox 142.0.1 に PWA 用 CSS
  を読み込ませた DOM 試験で、右クリックの到達とダブルクリック選択が
  失敗から成功に変化した。読み取り専用・欄外・編集可能な入力の対照例も成功。
  自動受信外の明示許可案件であり、専用許可ファイルは使用済みに移動した。
- [KAN-166](https://example-steward.atlassian.net/browse/KAN-166)、
  [FI](https://example-steward.atlassian.net/wiki/spaces/FI/pages/10000005)、
  [Discord](https://discord.com/channels/1000000000000000001/1000000000000000002/1000000000000000005)
  の原本を照合。処理保留と下書き作成は異なるイベント。再送しない。
- [初版の監査](https://github.com/Floorp-Projects/Floorp/pull/3362#pullrequestreview-6405425466)
  で実際のアプリの起動・再起動試験の欠落を確認した。
  f4ac7419b286caaa921209326e8f6d02d85010ff に手順書と pwa.readonly-address
  を追加。main の cases.py で既存 22 件の不変と 計 23 件の受理を確認し、別 ACP
  セッションのレビュー後に専用ブランチを更新した。 直後の PR 照合では新しい head
  を確認できず、再送せずにブランチ、PR、比較結果を再取得。
  台帳に初版と観測履歴を残し、verified_revision だけを新しい監視対象にする。
- [候補](https://github.com/Floorp-Projects/Floorp/actions/runs/50236317852)、
  [製品](https://github.com/Floorp-Projects/Floorp/actions/runs/50236317831)、
  [ランナー](https://github.com/Floorp-Projects/Floorp/actions/runs/50236317839)
  は新しい head で自動起動。実行結果と実機確認は別途照合する。
- 2
  版目の[静的監査](https://github.com/Floorp-Projects/Floorp/pull/3362#pullrequestreview-6405471657)
  は合格。契約試験の 41 と 38 の不一致を手元で再現した。必須ケースの一意性、
  手動対象 3 環境、従来の 38 件と Daylight 除外時の 24 件にそれぞれ 3 件を
  加えた合計を検査する。独立レビュー後に専用ブランチだけを前進させた。
- 3 版目 0be6af956a19e510c88e37d9e34f6ba3058b0dd0 の
  [契約試験](https://github.com/Floorp-Projects/Floorp/actions/runs/50237340579/job/154941587762)
  は GitHub で全 243 件成功。Windows の単独実行では環境変数を空にする製品試験で
  Git の起動に失敗し 1 エラー、5 件スキップ。静的監査は版ごとに確認する。
  [候補](https://github.com/Floorp-Projects/Floorp/actions/runs/50237340579)、
  [製品](https://github.com/Floorp-Projects/Floorp/actions/runs/50237340636)、
  [ランナー](https://github.com/Floorp-Projects/Floorp/actions/runs/50237340583)
  の開始は正式合格を意味しない。
- 初回の更新は verified_revision、以後は verified_revision_2 からの正規の連番で
  確認済みの最大番号を監視する。未確定、末尾に文字のある記録、先頭ゼロの番号を
  除外し、初版と過去の受領記録は残す。監視処理からはブランチを更新しない。

## 2026-12-18　#3363 以降の PR 監視

[新しい QA 手順](https://github.com/Floorp-Projects/Floorp/blob/8266e461e0bd5e501848e36d279d9334c407a37e/tools/agentic_qa/README.md)
に合わせ、VPS に Steward の 4baee7d を配置。main の 7 定義と #3363
のマージを確認した。 trial_ready
は定義の一致だけを示す。設定の有効化や正式合格は保証しない。

- 保護された main のゲートは PR ごとの設計と Mira 監査を担当する。 Steward は
  GitHub の実行元、試行、診断 1 件、追試設計、3 OS の実行、観測結果の検証、
  最終再検証とステータスを照合する。plan、adapt、verdict の成果物は所属、名前、
  ID、サイズ、期限を照合し、内容の再検証はゲート側が担当する。
- gate_reported は正式な成功報告と必要な CI が揃った観測状態。shadow_only、
  stale_main、試行だけの成功は代替しない。旧環境の手動承認ジョブは #3363
  で廃止。 通常のコードレビューと人間によるマージは維持する。
- #3362 の旧版は Windows の別ビルド試験と Linux 製品試験で停止。 main
  と競合し、旧 manual 形式は受理されない。再実行、再送を行っていない。
- [#3367](https://github.com/Floorp-Projects/Floorp/pull/3367) は保護された
  実行器に pwa.readonly-address を追加する別の下書き。新ケースはまだ未登録。
  [契約試験](https://github.com/Floorp-Projects/Floorp/actions/runs/50299390050/job/155149266911)
  348 件は成功。ローカルの受理試験では既存 22 件を保ったまま 23 件目を browser
  として認識した。実機での証拠は未取得。隔離ゲスト上で修正前後を検証し、
  マージ時に agentic_qa_product.yml を再照合する。実行器単独の合格で #3362
  の製品検証を完了扱いにしない。
