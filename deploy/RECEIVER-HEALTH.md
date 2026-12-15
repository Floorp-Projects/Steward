# GitHub 受信の定期確認

2026-12-16 に isHosting 上で有効化。受信プロセスと別に起動後 2 分、 以降 5
分ごとに実行する。ローカルの /healthz と /readyz がともに 204
を返し、読み取り専用トランザクションで対象リポジトリと インストール
ID、配達記録と受領記録の対応、ダイジェストの形式を確認する。
署名の再計算、GitHub 側で未配達の通知の検出、外部からの到達性確認は含まない。

## 設置

既存の受信版 8c0c6856f427 と検証用の読み取り専用ソース一式を使用する。
receiver_health.ts を /opt/floorp-steward/sandbox/rootfs/opt/steward/deploy/
に、同名の steward-receiver-health.service と steward-receiver-health.timer を
/etc/systemd/system/ に配置する。いずれも root 所有、0644。 版の更新時は Deno
とソースのパス、インストール ID を確認する。

    sudo systemctl daemon-reload
    sudo systemctl start steward-receiver-health.service
    sudo journalctl -u steward-receiver-health.service -n 5 -o cat
    sudo systemctl enable --now steward-receiver-health.timer
    systemctl list-timers steward-receiver-health.timer

## 判定

- 初回は deliveries 6、invalid と orphan は 0、openPending 0、 closedPending
  3、jobs と operations は 0。終了済みのテストも受信記録として残す。
- openPending は未分類の開いた案件。受信専用の間は自動着手しない。
- http 失敗時は受信プロセスと受付状況を確認。ledger 失敗時は版と ID、
  台帳と受領記録を照合する。自動再起動・再送・外部通知は行わない。
- 監視だけを停止するには sudo systemctl disable --now
  steward-receiver-health.timer を実行する。受信サービス、台帳、既存 Bot
  はそのまま維持する。
