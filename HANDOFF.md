# Steward の引き継ぎ

このリポジトリはソースと合成試験を含みます。公開用に接続先の識別子を置換しました。
過去の接続記録、ドメイン、サービス定義、タスク番号は稼働状態を保証しません。
公開版に実際の資格情報を設定しないでください。実環境の接続先と展開手順は Floorp
Internal の「Floorp Steward 運用引き継ぎ」を参照してください。

## 新しい環境での確認

Git、Deno 2.9.4、Python 3.11 以降、Node.js 24 と npm を使用します。
新しい作業場所を用意し、引き継ぎ記録のコミットと照合してください。 既存の DB
や利用者のプロファイルは不要です。

```sh
git clone https://github.com/Floorp-Projects/Steward.git
cd Steward
git rev-parse HEAD
deno task check
deno task demo
deno task intake-smoke
deno task receiver-smoke
python -X utf8 -B -m unittest discover -s deploy -p "*_test.py"
python -X utf8 -B -m unittest discover -s deploy/auto -p "*_test.py"
python -X utf8 -B deploy/auto/linked_test.py
npm ci --prefix ui
npm run build --prefix ui
```

管理画面のデモは `deno task dashboard` でローカル起動します。
本番と分離し、外部公開しないでください。受信専用の配布試験には空の出力先を作り
`python -B deploy/package_receiver.py ../release` を使用します。
これは自動処理や本番台帳を含まない ZIP です。

## 設計と検証範囲

- [受入記録](ACCEPTANCE.md) と [移行条件](MIGRATION.md)
  で仕様と未検証項目を確認します。
- [受信](deploy/RECEIVER.md) と [監視](deploy/RECEIVER-HEALTH.md)
  は署名付き通知を保存し、処理状況を検査します。
- [自動処理](deploy/auto/worker.py) は受信・観測済みの候補を一件ずつ扱います。
  [台帳](deploy/auto/ledger.py) の送信開始と受領記録を区別します。
  送信結果が不明なときは外部の原本を照合するまで再送しません。
- [運用設計](deploy/README.md) と
  [過去の接続記録](deploy/PRODUCTION-CONNECTIONS.md)
  を参照してください。試験専用スクリプトや過去の例外承認を再実行しないでください。
- ブラウザ本体の正式 QA は Floorp 側の保護された定義に従います。
  このリポジトリの試験成功だけで本番合格やマージを判断できません。
