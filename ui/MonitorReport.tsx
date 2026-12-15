import type { MonitorKey, MonitorResult, MonitorRow } from "./monitor_types.ts";

const labels: Record<MonitorKey, string> = {
  worker: "作業監視",
  activeIssue: "作業中の Issue 照合",
  backlog: "既存案件の取込",
  openings: "新着の審査",
  transitions: "GitHub 開閉通知の照合",
  reassessments: "終了案件の再評価",
  answers: "報告者の回答",
  formal: "正式 QA",
  archive: "QA 原本の保管容量",
  aging: "滞留の確認",
  ranking: "自動順位の判定",
  github: "GitHub 配信",
  githubReceiver: "GitHub 受信",
  discord: "Discord 配信",
  discordGateway: "Discord 受信接続",
  discordInbox: "Discord 受信台帳",
  discordPosts: "Discord 投稿台帳",
  discordThreads: "Discord スレッド作成",
  jira: "Jira 配信",
  confluence: "Confluence 配信",
};
const results: Record<MonitorResult, string> = {
  gatewayConnecting: "接続を開始",
  gatewayHeld: "通常指示を保留中",
  gatewayWaiting: "再接続待ち",
  gatewayReleased: "通常指示の受付を許可",
  gatewayDenied: "接続許可を確認できず",
  workspaceUntracked: "作業環境の照合が必要",
  intakeErrors: "24 時間以内に受付失敗",
  dispatching: "送信中の記録あり",
  lookupOnly: "投稿の照合待ち",
  capacityOk: "残量に余裕あり",
  capacityLow: "残量わずか",
  capacityFull: "保存余力なし",
  idle: "今回の処理なし",
  waiting: "確認待ちあり",
  processed: "処理あり",
  unavailable: "巡回エラー",
  unconfirmed: "受信結果が未確認",
  suspended: "運転設定により休止",
};
const phases: Record<MonitorRow["phase"], string> = {
  unobserved: "記録なし",
  unknown: "判定不能",
  stopped: "監視終了",
  unfinished: "終了未確認",
  prolonged: "長時間の終了未確認",
  overdue: "次回予定超過",
  scheduled: "次回待ち",
};
function stamp(ms: number) {
  if (ms > 8640000000000000) return "時刻不明";
  const iso = new Date(ms).toISOString();
  return <time dateTime={iso}>{iso.slice(0, 19).replace("T", " ")}</time>;
}
function phaseProblem(row: MonitorRow) {
  return row.phase === "overdue" || row.phase === "unknown" ||
    row.phase === "stopped" || row.phase === "prolonged";
}
function resultProblem(row: MonitorRow) {
  return "result" in row &&
    (row.result === "gatewayHeld" || row.result === "gatewayDenied" ||
      row.result === "gatewayWaiting" ||
      row.result === "workspaceUntracked" || row.result === "intakeErrors" ||
      row.result === "unavailable" ||
      row.result === "unconfirmed" ||
      row.result === "dispatching" || row.result === "lookupOnly" ||
      row.result === "capacityLow" || row.result === "capacityFull");
}
function resultLabel(key: MonitorKey, result: MonitorResult | null) {
  if (key === "activeIssue") {
    if (result === "unconfirmed") return "停止・再確認待ち";
    if (result === "processed") return "公開情報を確認";
    if (result === "idle") return "照合対象なし";
    if (result === "waiting") return "再照合待ち";
  }
  if (key === "githubReceiver" && result === "idle") {
    return "24 時間以内の失敗記録なし";
  }
  if (key === "discordPosts" && result === "idle") return "未確定の予約なし";
  if (!result) return "未確定";
  if (key === "archive" && result === "unavailable") return "測定不能";
  if (key === "discordThreads" && result === "unconfirmed") {
    return "作成結果が未確認";
  }
  if (key === "discordInbox" && result === "idle") return "未確認の受信なし";
  return results[result];
}
const reviewHelp: Partial<Record<MonitorKey, string>> = {
  openings:
    "元の判定記録を照合してください。編集前の判定で新版を承認しないでください。",
  answers: "質問の受領記録と報告者の最新の回答を確認してください。",
  transitions:
    "開閉の受領と最新の履歴を照合してください。開閉操作は繰り返さないでください。",
  reassessments:
    "終了後の追記と最新の開閉履歴を確認してください。人が閉じた案件は再開の提案に留めます。",
};
const guidance: Partial<Record<MonitorResult, string>> = {
  capacityLow: "次の取り込み前に、保管上限とディスクの空きを確認してください。",
  capacityFull:
    "既存の原本を残したまま容量を確保し、保留分を再取得してください。",
  unavailable: "保管先と測定権限を確認し、残量を再測定してください。",
};
export default function MonitorReport({ rows }: { rows: MonitorRow[] | null }) {
  if (!rows) return <p className="notice">巡回記録を取得できません。</p>;
  const reviews =
    rows.filter((r) =>
      "result" in r && r.result === "waiting" && reviewHelp[r.key]
    ).length;
  const warnings =
    rows.filter((r) => phaseProblem(r) || resultProblem(r)).length;
  const active = rows.find((r) => r.key === "activeIssue" && resultProblem(r));
  const unresolved = rows.some((r) =>
    r.key === "discordInbox" && "result" in r && r.result === "unconfirmed"
  );
  const pendingThread = rows.some((r) =>
    r.key === "discordThreads" && "result" in r && r.result === "unconfirmed"
  );
  const archive = rows.find((r) => r.key === "archive" && resultProblem(r));
  const receiver = rows.find((r) =>
    r.key === "githubReceiver" && (phaseProblem(r) || resultProblem(r))
  );
  const gateway = rows.find((r) =>
    r.key === "discordGateway" && (phaseProblem(r) || resultProblem(r))
  );
  const posts = rows.find((r) => r.key === "discordPosts" && resultProblem(r));
  const missing = rows.filter((r) => r.phase === "unobserved").length;
  const prolonged = rows.filter((r) => r.phase === "prolonged").length;
  const unfinished = rows.filter((r) => r.phase === "unfinished").length +
    prolonged;
  return (
    <details className="monitor-report">
      <summary>
        常駐監視の記録{" "}
        <span className={warnings ? "attention" : ""}>
          要確認 {warnings} 件
        </span>{" "}
        <span className="monitor-counts">
          {active && "result" in active && (
            <span className="attention">
              作業中の Issue · {resultLabel(active.key, active.result)}
            </span>
          )}
          {rows.some((r) =>
            r.key === "worker" && "result" in r &&
            r.result === "workspaceUntracked"
          ) && <span className="attention">作業環境の確認待ち</span>}
          {receiver && (
            <span className="attention">
              GitHub 受信 ·{" "}
              {phaseProblem(receiver) ? phases[receiver.phase] : "受付失敗"}
            </span>
          )}
          {receiver && "recentConflictAt" in receiver &&
            receiver.recentConflictAt != null && (
            <span className="attention">配信 ID の衝突（409）</span>
          )}
          {archive && "result" in archive && (
            <span className="attention">
              QA 保管先 · {resultLabel(archive.key, archive.result)}
            </span>
          )}
          {gateway && (
            <span className="attention">
              Discord 受信接続 ·{" "}
              {phaseProblem(gateway) || !("result" in gateway)
                ? phases[gateway.phase]
                : resultLabel(gateway.key, gateway.result)}
            </span>
          )}
          {unresolved && (
            <span className="attention">Discord 受信結果が未確認</span>
          )}
          {pendingThread && (
            <span className="attention">スレッド作成結果が未確認</span>
          )}
          {posts && "result" in posts && (
            <span className="attention">
              Discord 投稿 · {resultLabel(posts.key, posts.result)}
            </span>
          )}
          {reviews > 0 && <span>GitHub 照合待ち {reviews} 種類</span>}
          <span>終了未確認 {unfinished} 件</span>
          {prolonged > 0 && (
            <span className="attention">うち長時間 {prolonged} 件</span>
          )}
          <span>記録なし {missing} 件</span>
        </span>
      </summary>
      <p>
        更新時点の記録です。時刻は UTC
        です。外部サービスの稼働や送信成功は別途確認してください。
      </p>
      <p>
        終了未確認には実行中の巡回も含みます。記録なしの場合、未設定か未起動かは分かりません。
      </p>
      <ul>
        {rows.map((r) => (
          <li key={r.key}>
            <div>
              <strong>{labels[r.key]}</strong>
              <b className={phaseProblem(r) ? "attention" : ""}>
                {(r.key === "discordGateway" || r.key === "githubReceiver") &&
                    r.phase === "scheduled"
                  ? "更新期限内"
                  : phases[r.phase]}
              </b>
            </div>
            {"started" in r && (
              <>
                <div>
                  <span>
                    {r.key === "githubReceiver"
                      ? "受付履歴"
                      : r.key === "discordGateway" && phaseProblem(r)
                      ? "最後の記録"
                      : r.phase === "prolonged" || r.phase === "unfinished"
                      ? "前回の結果"
                      : "最終結果"}
                  </span>
                  <span className={resultProblem(r) ? "attention" : ""}>
                    {resultLabel(r.key, r.result)}
                  </span>
                </div>
                {r.key === "worker" && r.result === "workspaceUntracked" && (
                  <p className="attention">
                    <span>新しい作業の開始を保留しています。</span>
                    <span>
                      未登録の環境を検出したか、環境一覧の確認が中断されました。
                    </span>
                    <span>
                      管理台帳と作業キュー、環境の生成・削除記録を照合してください。
                    </span>
                    <span>再起動だけでは保留は解除されません。</span>
                  </p>
                )}
                {r.result === "waiting" && reviewHelp[r.key] && (
                  <p className="attention">{reviewHelp[r.key]}</p>
                )}
                {r.key === "ranking" && r.result === "waiting" && (
                  <p className="attention">
                    審査番号と有効期限、案件の版、採点設定を確認してください。適用済みの記録は再利用しません。
                  </p>
                )}
                {r.key === "ranking" && r.result === "unavailable" && (
                  <p className="attention">
                    審査元の応答と保存状況を確認してください。他の案件は順位が更新されている場合があります。
                  </p>
                )}
                {r.key === "githubReceiver" && (
                  <>
                    {r.failed != null && (
                      <div>
                        <span>直近の 5xx</span>
                        {stamp(r.failed)}
                      </div>
                    )}
                    {r.rejected != null && (
                      <div>
                        <span>直近の 4xx</span>
                        {stamp(r.rejected)}
                      </div>
                    )}
                    {r.recentConflictAt != null && (
                      <div className="attention">
                        <span>配信 ID の衝突（409）</span>
                        {stamp(r.recentConflictAt)}
                      </div>
                    )}
                    {phaseProblem(r) && (
                      <p className="attention">
                        受信プロセスと監視記録の更新を確認してください。
                      </p>
                    )}
                    {r.recentConflictAt != null
                      ? (
                        <p className="attention">
                          <span>同じ配信 ID で異なる通知を受信しました。</span>
                          <span>
                            再送せず、GitHub
                            の配信記録と受付台帳を照合してください。
                          </span>
                        </p>
                      )
                      : resultProblem(r) && (
                        <p className="attention">
                          GitHub
                          の配信記録と受付台帳を照合し、未受理分を確認してください。
                        </p>
                      )}
                  </>
                )}
                {r.key === "activeIssue" && r.result === "unconfirmed" && (
                  <p className="attention">
                    作業環境の終了を確認し、受信台帳と最新の Issue
                    を照合してください。
                  </p>
                )}
                {r.key === "activeIssue" && r.result === "unavailable" && (
                  <p className="attention">
                    取得先と利用制限を確認してください。照会失敗だけで終了とは判断できません。
                  </p>
                )}
                {r.phase === "prolonged" && (
                  <p className="attention">
                    5 分と巡回間隔の 3
                    倍をともに超えました。再実行の前に、処理が続いているか確認してください。
                  </p>
                )}
                {r.key === "archive" && r.result && guidance[r.result] && (
                  <p className="attention">
                    <span>{guidance[r.result]}</span>
                  </p>
                )}
                {r.key === "discordGateway" && (
                  phaseProblem(r) || r.result === "unavailable" ||
                    r.result === "gatewayDenied"
                    ? (
                      <p className="attention">
                        受信担当と接続許可を確認してください。以前の受付許可は現在の接続を保証しません。
                      </p>
                    )
                    : r.result === "gatewayHeld"
                    ? (
                      <p className="attention">
                        切断中の履歴と担当世代を照合してください。確認後も保留中の指示は実行されません。
                      </p>
                    )
                    : r.result === "gatewayWaiting"
                    ? (
                      <p className="attention">
                        再接続の待機中です。停止指示の結果は運転状態と操作履歴で確認してください。
                      </p>
                    )
                    : null
                )}
                {r.key === "discordPosts" && r.result === "dispatching" && (
                  <p className="attention">
                    <span>
                      担当を切り替える前に、送信処理が続いているか確認してください。
                    </span>
                    <span>再送せず、投稿先と受領記録を照合してください。</span>
                  </p>
                )}
                {r.key === "discordPosts" && r.result === "lookupOnly" && (
                  <p className="attention">
                    再送せず、元のスレッドの投稿と受領記録を照合してください。
                  </p>
                )}
                {r.key === "discordInbox" && r.result === "unconfirmed" && (
                  <p className="attention">
                    <span>
                      指示を再送せず、現在の運転状態と操作履歴を照合してください。
                    </span>
                    <span>返信は元投稿と送信予約も確認してください。</span>
                  </p>
                )}
                {r.key === "discordThreads" && r.result === "unconfirmed" && (
                  <p className="attention">
                    新たに作成せず、旧担当と作成記録を照合してください。
                  </p>
                )}
                {r.lastAt !== null && (
                  <div>
                    <span>
                      {r.key === "githubReceiver"
                        ? "最終稼働記録"
                        : "結果の記録"}
                    </span>
                    {stamp(r.lastAt)}
                  </div>
                )}
                {r.stopped !== null
                  ? (
                    <div>
                      <span>監視終了</span>
                      {stamp(r.stopped)}
                    </div>
                  )
                  : r.phase === "unfinished" || r.phase === "prolonged"
                  ? (
                    <div>
                      <span>巡回開始</span>
                      {stamp(r.started)}
                    </div>
                  )
                  : r.lastAt !== null && (
                    <div>
                      <span>
                        {r.key === "githubReceiver" ||
                            r.key === "discordGateway"
                          ? "更新の期限"
                          : "次回予定"}
                      </span>
                      {stamp(r.lastAt + r.intervalMs)}
                    </div>
                  )}
              </>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
