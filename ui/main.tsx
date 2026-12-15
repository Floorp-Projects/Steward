import {
  type RetirementWait,
  retirementWaitLabels,
  type WorkspaceStop,
  workspaceStopLabels,
} from "./workspace_stop.ts";
import { isMergeWait, type QAWait, qaWaitLabels } from "./qa_wait.ts";
import type { PublicationCounts } from "./PublicationStatus.tsx";
import type { MonitorRow } from "./monitor_types.ts";
import { auditReason, type Denial, denialReasons } from "./audit.ts";
import type { QuotaObservation, QuotaRead } from "./QuotaReport.tsx";
import type { DecisionJob } from "./Decisions.tsx";
import { createRoot } from "react-dom/client";
import { lazy, Suspense, useState } from "react";
import { useDashboard } from "./useDashboard.ts";
import type { Classification } from "./Classify.tsx";
import type { OutcomeReport } from "./outcome_types.ts";
import { Badge, Button, ChakraProvider, defaultSystem } from "@chakra-ui/react";
import * as summary from "./summary.ts";
import "./style.css";
function loadFailure(section: string, role: "status" | "alert" = "status") {
  return () => ({
    default: () => (
      <p role={role}>{section}を読み込めません。再読み込みしてください。</p>
    ),
  });
}
const Guidance = lazy(() =>
  import("./QAGuidance.tsx").catch(loadFailure("確認手順"))
);
function QAHelp({ reason }: { reason: QAWait }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="qa-guide"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>確認手順</summary>
      {open && (
        <Suspense fallback={<span>読み込み中…</span>}>
          <Guidance reason={reason} />
        </Suspense>
      )}
    </details>
  );
}
const PublicationStatus = lazy(() =>
  import("./PublicationStatus.tsx").catch(loadFailure("掲載状況"))
);
const Ranking = lazy(() =>
  import("./Ranking.tsx").catch(() => ({
    default: () => <p role="status">自動順位の根拠を読み込めません。</p>,
  }))
);
const Flow = lazy(() =>
  import("./Flow.tsx").catch(loadFailure("滞留とレビュー待ちの集計"))
);
const DeliveryReview = lazy(() =>
  import("./DeliveryReview.tsx").catch(loadFailure("配信の詳細"))
);
const Outcomes = lazy(() =>
  import("./Outcomes.tsx").then(({ Outcomes }) => ({ default: Outcomes }))
    .catch(loadFailure("月別集計の操作"))
);
const QuotaReport = lazy(() =>
  import("./QuotaReport.tsx").then(({ QuotaReport }) => ({
    default: QuotaReport,
  })).catch(loadFailure("契約枠の表示"))
);
const Classify = lazy(() =>
  import("./Classify.tsx").then(({ Classify }) => ({ default: Classify }))
    .catch(loadFailure("判定フォーム", "alert"))
);
const MonitorReport = lazy(() =>
  import("./MonitorReport.tsx").catch(() => ({
    default: () => (
      <p className="notice">
        巡回記録の表示を読み込めません。再読み込みしてください。
      </p>
    ),
  }))
);
const Decisions = lazy(() =>
  import("./Decisions.tsx").catch(loadFailure("判断フォーム", "alert"))
);
const Reconsider = lazy(() =>
  import("./Reconsider.tsx").catch(loadFailure("提案フォーム", "alert"))
);
const labels: Record<string, string> = {
  "github-check": "GitHub 確認待ち",
  "intake-reviewed": "受付情報を照合",
  running: "稼働中",
  paused: "一時停止中",
  emergency: "緊急停止中",
  working: "作業中",
  queued: "着手待ち",
  blocked: "保留",
  reporter: "回答待ち",
  qa: "QA 待ち",
  review: "レビュー待ち",
  closed: "完了",
  opened: "新規受付",
  claimed: "作業開始",
  baseline: "再現条件と受入条件を記録",
  proposal: "変更根拠を記録",
  "check-rerun": "必須 CI を再実行",
  "review-change": "レビュー指摘・競合で再調査",
  reinvestigate: "再調査を依頼",
  handoff: "人間への引き継ぎ",
  stopping: "終了確認中",
  session: "セッション保存",
  priority: "優先度変更",
  spec: "仕様判断待ち",
  interrupted: "中断",
  limit: "上限到達",
  quota: "利用枠待ち",
  unchanged: "条件変化待ち",
  assigned: "担当者対応中",
  pause: "一時停止",
  resume: "再開",
  investigate: "原因調査",
  "human-closed": "担当者がクローズ",
  closing: "クローズ後の終了確認中",
  "human-reopened": "担当者が再開",
  "reopen-proposed": "再開を提案",
  knowledge: "知識を記録",
  backlog: "既存案件を受付",
  resumed: "作業再開",
  "quota-restored": "契約枠の復活を確認",
  reopened: "完了後の再開",
  failure: "作業失敗",
  head: "変更を検出",
  expect: "検証を予約",
  result: "検証結果を記録",
  "delivery-retry": "配信の再試行予約",
  hours: "週次工数の登録",
  decision: "判断の記録",
  view: "状況確認",
  triage: "分類",
  implement: "実装",
  verify: "検証判定",
};
const name = (s: string) => labels[s] ?? s;
const priorities = ["最優先", "高", "中", "通常", "低"];
const referenceNames = {
  pull: "PR",
  commit: "コミット",
  qa: "QA 実行",
  jira: "Jira",
  confluence: "調査ページ",
};
type State = summary.Summary & PublicationCounts & {
  monitors?: MonitorRow[] | null;
  outcomes?: OutcomeReport | null;
  quota?: QuotaObservation | null;
  quotaRead?: QuotaRead | null;
  mode: string;
  demo: boolean;
  jiraWorkflow?: { uncertain: number; rejected: number };
  occupied: boolean;
  modeRevision: number;
  limit: number;
  deliveryNext?: number | null;
  deliveryExceptions?: import("./delivery_types.ts").DeliveryException[];
  grants: string[];
  hours?: import("./hours.ts").Week[] | null;
  measurementFailed?: boolean;
  jobs: (DecisionJob & {
    stage: string;
    qaWait?: QAWait;
    workspaceStop?: WorkspaceStop;
    priority: number;
    ranking?: import("./Ranking.tsx").Breakdown | null;
    failures: number;
    roles: string[];
    links: { kind: keyof typeof referenceNames; href: string }[];
    stopping: boolean;
    retirementWait?: RetirementWait;
    quotaPending?: boolean;
    retryAt: number | null;
    reopening: boolean;
    closing: boolean;
    proposed?: boolean;
    handoff?: {
      owner: "legacy" | "steward";
      generation: number;
      reports: number;
      requests: number;
      replies: number;
    } | null;
    followupPending?: boolean;
    closurePending?: boolean;
    earlyFollowups?: { awaitingClosure: number; unmatched: number };
  })[];
  historyNext: number | null;
  auditNext: number | null;
  commandResult?: {
    id: string;
    action: string;
    allowed: boolean;
    reason: string;
  } | null;
  history: {
    id: number;
    ts: string;
    issue: number;
    event: string;
    classification?: Classification;
  }[];
  audit: {
    source?: "discord" | "dashboard";
    reason?: Denial | "applied";
    id: number;
    ts: string;
    action: string;
    change?: { issue: number; from: number; to: number };
    allowed: boolean;
  }[];
};
function SessionSummary(
  { job }: { job: State["jobs"][number] },
) {
  const recovery = job.stopping && job.retirementWait &&
      Object.hasOwn(retirementWaitLabels, job.retirementWait)
    ? retirementWaitLabels[job.retirementWait]
    : null;
  const early = job.earlyFollowups;
  const pending = job.closurePending && job.stage !== "queued";
  const followup = job.stage === "closed" && job.followupPending === true;
  const stop = (job.stage === "blocked" || job.stopping) && job.workspaceStop &&
      Object.hasOwn(workspaceStopLabels, job.workspaceStop)
    ? workspaceStopLabels[job.workspaceStop]
    : null;
  const wait =
    (job.stage === "qa" || job.stage === "review" && isMergeWait(job.qaWait)) &&
      job.qaWait &&
      Object.hasOwn(qaWaitLabels, job.qaWait)
      ? qaWaitLabels[job.qaWait]
      : null;
  return (
    <>
      {job.roles.map(name).join(" · ") ||
        (wait || recovery || stop || followup || early || pending ? null : "—")}
      {pending && (
        <span className="followup-notice attention">
          GitHub の開閉状態を確認してください。
        </span>
      )}
      {early && early.awaitingClosure > 0 && (
        <span className="followup-notice">
          追記 {early.awaitingClosure} 件の終了通知待ち
        </span>
      )}
      {early && early.unmatched > 0 && (
        <span className="followup-notice attention">
          追記 {early.unmatched}{" "}
          件と終了記録が一致しません。GitHub の履歴を確認してください。
        </span>
      )}
      {followup && (
        <span className="qa-wait">終了後の追記を確認してください</span>
      )}
      {recovery && (
        <span className="workspace-stop attention">
          前回の照合で{recovery}作業枠を保持しています。
        </span>
      )}
      {stop && <span className="workspace-stop">{stop}</span>}
      {wait && job.qaWait && (
        <>
          <span className="qa-wait">{wait}</span>
          <QAHelp key={job.qaWait} reason={job.qaWait} />
        </>
      )}
    </>
  );
}

function queuedHold(job: State["jobs"][number]) {
  return job.stage === "queued" &&
    !!(job.hold || job.reopening || job.closurePending || job.retryAt);
}
function countOther(jobs: State["jobs"]) {
  return jobs.filter((j) =>
    queuedHold(j) || (j.stage === "blocked" && j.hold !== "spec")
  );
}
function refusal(reason: string) {
  const code = auditReason(reason);
  return code && code !== "applied"
    ? "拒否されました（" + denialReasons[code] + "）。"
    : "拒否されました。操作履歴を確認してください。";
}
function App() {
  const {
    data,
    workspace,
    needsLogin,
    error,
    busy,
    updated,
    result,
    load,
    page,
    browse,
    period,
    pending,
    resolved,
  } = useDashboard<State>();
  const [all, expand] = useState(false);
  const [showAudit, expandAudit] = useState(false);
  const navigation = (
    kind: "history" | "audit" | "delivery",
    next: number | null,
  ) => (
    <div className="pager">
      {page[kind] && (
        <Button
          size="sm"
          variant="outline"
          disabled={!!busy}
          onClick={() => browse(kind)}
        >
          {kind === "delivery" ? "最新の予約に戻る" : "最新に戻る"}
        </Button>
      )}
      {next && (
        <Button
          size="sm"
          variant="outline"
          disabled={!!busy}
          onClick={() => browse(kind, next)}
        >
          {kind === "delivery" ? "さらに前の予約" : "さらに前の履歴"}
        </Button>
      )}
    </div>
  );
  const refresh = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={!!busy}
      onClick={() => load()}
    >
      更新
    </Button>
  );
  if (!data) {
    if (workspace && error) {
      return (
        <main className="workspace-login">
          <section>
            <strong>
              <i /> Steward
            </strong>
            <h1>作業キューにログイン</h1>
            {!needsLogin && <p role="alert">{error}</p>}
            <p>
              floorp.app の Google Workspace
              アカウントでログインしてください。操作できる範囲は担当者の権限によって変わります。
            </p>
            <form method="post" action="/auth/login">
              <Button type="submit" colorPalette="teal" disabled={!!busy}>
                Google でログイン
              </Button>
              {refresh}
            </form>
            {!needsLogin && (
              <form method="post" action="/auth/logout">
                <Button type="submit" size="sm" variant="outline">
                  ログアウト
                </Button>
              </form>
            )}
          </section>
        </main>
      );
    }
    return (
      <main>
        {error
          ? (
            <>
              <p role="alert">{error}</p>
              {refresh}
            </>
          )
          : "読み込み中…"}
      </main>
    );
  }
  const locked = !!error || (!!busy && busy !== "refresh");
  const stopping = data.occupied && data.mode === "emergency";
  const { jobs, mode, history, audit, grants } = data;
  const decisions =
    jobs.filter((j) => j.stage === "blocked" && j.hold === "spec").length;
  const other = countOther(jobs);
  const toggle = mode === "running" ? "pause" : "resume";
  const count = (...states: string[]) =>
    jobs.filter((j) => states.includes(j.stage)).length;
  return (
    <>
      <header>
        <strong>
          <i /> Steward
        </strong>
        <div className="update">
          {data.demo && <Badge colorPalette="teal">ローカルデモ</Badge>}
          <time>更新 {updated}</time>
          {refresh}
          {workspace && (
            <form method="post" action="/auth/logout">
              <Button size="sm" type="submit" variant="outline">
                ログアウト
              </Button>
            </form>
          )}
        </div>
      </header>
      <main>
        <div className="bar">
          <div className="title">
            <h1>作業キュー</h1>
            <Badge colorPalette={mode === "running" ? "teal" : "orange"}>
              {error ? "状態未確認" : name(mode)}
            </Badge>
          </div>
          <Button
            variant="outline"
            disabled={locked || stopping || !grants.includes(toggle)}
            onClick={() => load("/" + toggle, data.modeRevision, name(toggle))}
          >
            {toggle === "pause" ? "Ⅱ" : "▶"} {name(toggle)}
          </Button>
          <Button
            colorPalette="red"
            disabled={busy === "/emergency" ||
              (mode === "emergency" && !error) ||
              !grants.includes("emergency")}
            onClick={() => load("/emergency", undefined, "緊急停止")}
          >
            ■ 緊急停止
          </Button>
        </div>
        {error ? <p role="alert">{error}</p> : (
          <p role="status">
            {busy && busy !== "refresh" ? "操作を確認中…" : result}
          </p>
        )}
        {!error && pending.length > 0 && !busy && (
          <p className="notice" role="alert">
            操作結果を照合中です。再送せず、更新して確認してください。未確認
            {" "}
            {pending.length} 件・照合 ID {pending[0]}
          </p>
        )}
        {!error && resolved && (
          <p className="notice" role="status">
            操作履歴と照合しました。{name(resolved.action)}は{resolved.allowed
              ? resolved.action === "delivery-retry"
                ? "受付済みです。配信結果は別途確認してください。"
                : "実行済みです。"
              : refusal(resolved.reason)}
          </p>
        )}
        {error ? null : (
          <>
            {mode !== "running" && (
              <p className="notice">
                {stopping
                  ? "作業環境の終了を確認中です。確認後に再開できます。"
                  : mode === "paused"
                  ? "新規の着手を停止しています。進行中の作業は継続します。"
                  : "新規の着手と配信を停止しています。再開後も中断した案件は保留されます。"}
              </p>
            )}
            {!grants.some((g) =>
              ["pause", "resume", "emergency", "priority", "decision", "hours"]
                .includes(
                  g,
                )
            ) && <p className="notice">閲覧専用です。</p>}
            <section>
              <div className="metrics">
                {Object.entries({
                  "着手待ち": jobs.filter((j) =>
                    j.stage === "queued" && !queuedHold(j)
                  ).length,
                  "作業枠": Number(data.occupied) + " / 1",
                  "回答・判断待ち": count("reporter") + decisions,
                  [
                    jobs.some((j) =>
                        j.stage === "review" && isMergeWait(j.qaWait)
                      )
                      ? "QA・レビュー・完了確認待ち"
                      : "QA・レビュー待ち"
                  ]: count("qa", "review"),
                }).map(([k, v]) => (
                  <div key={k}>
                    {k}
                    <b>{v}</b>
                  </div>
                ))}
              </div>
              {other.length > 0 && (
                <p className="held">
                  その他の保留 {other.length}{" "}
                  件{other.some((j) => j.hold === "interrupted") &&
                    "中断した案件は再開条件の確認が必要です。"}
                </p>
              )}
              <div className="scroll">
                <table className="jobs" aria-label="案件一覧">
                  <thead>
                    <tr>
                      {[
                        "課題番号",
                        "ステータス",
                        "セッション・待機理由・関連記録",
                        "試行回数",
                        "失敗 / 上限",
                        "優先度",
                      ].map((x) => <th scope="col" key={x}>{x}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map((j) => (
                      <tr key={j.issue}>
                        <td>
                          {data.demo || error ? <strong>#{j.issue}</strong> : (
                            <a
                              href={"https://github.com/Floorp-Projects/Floorp/issues/" +
                                j.issue}
                              rel="noopener noreferrer"
                              target="_blank"
                            >
                              #{j.issue}
                            </a>
                          )}
                        </td>
                        <td>
                          <Badge
                            colorPalette={j.closurePending || j.stopping
                              ? "orange"
                              : j.stage === "working"
                              ? "teal"
                              : j.stage === "qa"
                              ? "purple"
                              : j.stage === "queued"
                              ? "blue"
                              : "orange"}
                          >
                            {name(
                              j.stopping
                                ? "stopping"
                                : j.closing
                                ? "クローズ受領待ち"
                                : j.reopening
                                ? "再開の受領待ち"
                                : j.closurePending && j.stage === "queued"
                                ? "開閉の確認待ち"
                                : j.retryAt
                                ? "再照合待ち"
                                : j.stage === "review" && !j.hold &&
                                    isMergeWait(j.qaWait)
                                ? "完了確認待ち"
                                : j.hold ?? j.stage,
                            )}
                          </Badge>
                          {!!j.retryAt && (
                            <time className="retry-at">
                              {new Date(j.retryAt).toISOString().slice(5, 19)
                                .replace("T", " ")} UTC 以降
                            </time>
                          )}
                        </td>
                        <td data-label="セッション・待機理由">
                          <SessionSummary job={j} />
                          {!error && grants.includes("decision") &&
                            j.ranking !== undefined && (
                            <Suspense fallback="内訳を読み込み中…">
                              <Ranking value={j.ranking} />
                            </Suspense>
                          )}
                          {!error && j.quotaPending && (
                            <div className="attention quota-pending">
                              契約枠の復活を確認後、案件の再開判断が必要です。
                            </div>
                          )}
                          {!error && grants.includes("decision") &&
                            j.handoff !== undefined && (
                            <div className="discord-handoff">
                              {j.handoff === null
                                ? (
                                  <span className="attention">
                                    Discord の引継ぎ記録を確認できません
                                  </span>
                                )
                                : (
                                  <>
                                    <strong>
                                      Discord 引継ぎ ·{" "}
                                      {j.handoff.owner === "legacy"
                                        ? "旧Bot"
                                        : "Steward"} 担当
                                    </strong>
                                    <span>
                                      世代 {j.handoff.generation} · 添付{" "}
                                      {j.handoff.reports} 件
                                    </span>
                                    <span>
                                      未処理の依頼 {j.handoff.requests}{" "}
                                      件 · 返信 {j.handoff.replies} 件
                                    </span>
                                  </>
                                )}
                            </div>
                          )}
                          {!error && grants.includes("decision") &&
                            j.proposed !== undefined && (
                            <Suspense fallback="提案を読み込み中…">
                              <Reconsider
                                key={j.revision}
                                proposed={j.proposed}
                                issue={j.issue}
                                revision={j.revision}
                                locked={locked || mode === "emergency"}
                                load={load}
                              />
                            </Suspense>
                          )}
                          {!data.demo && !error && !!j.links?.length && (
                            <nav
                              className="case-links"
                              aria-label={"#" + j.issue + " 関連記録"}
                            >
                              {j.links.map(({ kind, href }) => (
                                <a
                                  key={kind}
                                  href={href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={"#" + j.issue + " " +
                                    referenceNames[kind] + "（新しいタブ）"}
                                >
                                  {referenceNames[kind]}
                                </a>
                              ))}
                            </nav>
                          )}
                        </td>
                        <td data-label="試行">{j.attempt}</td>
                        <td data-label="失敗 / 上限">
                          {j.failures} / {data.limit}
                        </td>
                        <td data-label="優先度">
                          <select
                            aria-label={"#" + j.issue + " 優先度"}
                            disabled={locked || !grants.includes("priority")}
                            value={j.priority}
                            onChange={(e) =>
                              load(
                                "/priority #" + j.issue + " " + e.target.value,
                                j.revision,
                                "#" + j.issue + " の優先度変更",
                              )}
                          >
                            {priorities.map((v, i) => (
                              <option key={v} value={i}>{v}</option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            {!error && grants.includes("decision") &&
              jobs.some((j) =>
                j.question || j.change || j.workspaceReview || j.emergencyReview
              ) &&
              (
                <Suspense fallback={<p>判断フォームを読み込んでいます…</p>}>
                  <Decisions
                    modeRevision={data.modeRevision}
                    jobs={jobs}
                    mode={mode}
                    locked={locked}
                    load={load}
                  />
                </Suspense>
              )}
            <Suspense fallback={<p>滞留を集計しています…</p>}>
              <Flow metrics={data.metrics} />
            </Suspense>
            <Suspense fallback={<p>月別集計の操作を読み込んでいます…</p>}>
              <Outcomes
                hours={!error && data.hours !== undefined
                  ? {
                    weeks: data.hours,
                    disabled: locked || mode === "emergency",
                    revision: data.modeRevision,
                    send: load,
                  }
                  : undefined}
                data={data.outcomes}
                busy={!!busy}
                change={period}
              />
            </Suspense>
            <section>
              <h2>
                作業環境の使用量と上限{" "}
                <small>
                  {data.resources &&
                    (data.demo ? "模擬値" : "計測値")}
                  {data.resources && "・#" + data.resources.issue}
                </small>
              </h2>
              {data.measurementFailed
                ? (
                  <p role="status">
                    使用量を取得できません。次の更新時に再確認します。
                  </p>
                )
                : data.resources
                ? (
                  <dl className="resources">
                    {summary.resourceRows(data.resources).map((
                      { label, value },
                    ) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )
                : <p>現在の作業枠の計測値はありません。</p>}
              {!error && data.quota !== undefined && (
                <Suspense fallback="契約枠を読み込み中…">
                  <QuotaReport data={data.quota} read={data.quotaRead} />
                </Suspense>
              )}
            </section>
            <div className="bottom">
              <section>
                <h2>
                  処理履歴{" "}
                  <Button
                    variant="plain"
                    colorPalette="teal"
                    onClick={() => {
                      if (all && page.history) void browse("history");
                      expand(!all);
                    }}
                  >
                    {all
                      ? "折りたたむ"
                      : data.historyNext
                      ? "履歴を開く →"
                      : "すべて見る →"}
                  </Button>
                </h2>
                {history.slice(all ? 0 : -5).reverse().map((h) => (
                  <div className="row" key={h.id}>
                    <time>{h.ts} UTC</time>
                    <b>#{h.issue}</b>
                    {h.event === "closed"
                      ? "クローズを決定"
                      : h.event === "reopened"
                      ? "再調査を決定"
                      : name(h.event)}
                    {h.classification && grants.includes("decision") && (
                      <Suspense fallback="判定フォームを読み込み中…">
                        <Classify
                          key={h.classification.previous}
                          value={h.classification}
                          event={h.id}
                          issue={h.issue}
                          disabled={locked}
                          send={load}
                        />
                      </Suspense>
                    )}
                  </div>
                ))}
                {all && navigation("history", data.historyNext)}
              </section>
              <section className="services">
                <h2>
                  サービス別の配信<Badge>
                    {data.demo ? "すべて未接続" : "送信予約"}
                  </Badge>
                </h2>
                <div className="scroll">
                  <table
                    className="summary"
                    aria-label="サービス別の送信予約件数"
                  >
                    <thead>
                      <tr>
                        <th scope="col">サービス</th>
                        <th scope="col">送信予約</th>
                        <th scope="col">照合待ち</th>
                        <th scope="col">試行上限</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.serviceRows(data.delivery).map((s) => (
                        <tr key={s.name}>
                          <th scope="row">{s.name}</th>
                          <td>{s.pending}</td>
                          <td className={s.uncertain ? "attention" : ""}>
                            {s.uncertain}
                          </td>
                          <td className={s.exhausted ? "attention" : ""}>
                            {s.exhausted}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="row">
                  送信予約の合計 <b>{data.pending} 件</b>
                </div>
                <p>照合待ちと試行上限に達した分も送信予約に含みます。</p>
                {!data.demo && !error && !!data.deliveryExceptions?.length &&
                  grants.includes("decision") && (
                  <Suspense fallback={<p>配信の詳細を読み込んでいます…</p>}>
                    <DeliveryReview
                      items={data.deliveryExceptions}
                      locked={locked}
                      send={load}
                    />
                  </Suspense>
                )}
                {!data.demo && !error && grants.includes("decision") &&
                  (page.delivery || data.deliveryNext) && (
                  <>
                    {page.delivery && !data.deliveryExceptions?.length && (
                      <p>この範囲に確認待ちの予約はありません。</p>
                    )}
                    {navigation("delivery", data.deliveryNext ?? null)}
                  </>
                )}
                {!data.demo && !error && data.monitors !== undefined &&
                  (
                    <Suspense fallback={<p>巡回記録を読み込み中…</p>}>
                      <MonitorReport rows={data.monitors} />
                    </Suspense>
                  )}
                {!!data.branchChecks && (
                  <div role="status">
                    <b className="attention">
                      GitHub ブランチの照合待ち {data.branchChecks} 件
                    </b>
                    <p>
                      ブランチの反映を確認するまで、該当する PR
                      の投稿を保留します。上の送信予約は PR などの投稿分です。
                    </p>
                  </div>
                )}
                {!!data.branchRejected && (
                  <div role="status">
                    <b className="attention">
                      GitHub ブランチの未反映確定 {data.branchRejected} 件
                    </b>
                    <p>再試行には、未反映の記録を指定した再承認が必要です。</p>
                  </div>
                )}
                {data.jiraWorkflow &&
                  (data.jiraWorkflow.uncertain > 0 ||
                    data.jiraWorkflow.rejected > 0) &&
                  (
                    <div className="investigations" role="status">
                      <h3>閲覧できる Jira のステータス変更</h3>
                      <p>
                        照合待ち {data.jiraWorkflow.uncertain} 件 ／ 未反映確定
                        {" "}
                        {data.jiraWorkflow.rejected} 件
                      </p>
                      <p>進捗コメントの送信とは別に集計しています。</p>
                    </div>
                  )}
                {(data.investigations !== undefined ||
                  data.knowledge !== undefined ||
                  data.priorities !== undefined) && (
                  <Suspense fallback={<p>掲載状況を読み込み中…</p>}>
                    <PublicationStatus data={data} />
                  </Suspense>
                )}
              </section>
            </div>
            {audit.length > 0 && (
              <section>
                <h2>
                  操作履歴{(audit.length > 5 || page.audit) && (
                    <Button
                      variant="plain"
                      colorPalette="teal"
                      onClick={() => {
                        if (showAudit && page.audit) void browse("audit");
                        expandAudit(!showAudit);
                      }}
                    >
                      {showAudit ? "折りたたむ" : "操作履歴を開く →"}
                    </Button>
                  )}
                </h2>
                {audit.slice(showAudit ? 0 : -5).reverse().map((a) => (
                  <div className="row" key={a.id}>
                    <time>{a.ts} UTC</time>
                    <span>
                      {a.source === "discord"
                        ? "Discord · "
                        : a.source === "dashboard"
                        ? "管理画面 · "
                        : ""}
                      {name(a.action)} {a.change &&
                        ("#" + a.change.issue + " " +
                          priorities[a.change.from] + " → " +
                          priorities[a.change.to])}
                    </span>
                    <b className={a.allowed ? undefined : "audit-denied"}>
                      {a.allowed
                        ? "実行"
                        : a.reason && a.reason !== "applied"
                        ? "拒否 · " + denialReasons[a.reason]
                        : "拒否 · 理由未記録"}
                    </b>
                  </div>
                ))}
                {showAudit && navigation("audit", data.auditNext)}
              </section>
            )}
          </>
        )}
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <ChakraProvider value={defaultSystem}>
    <App />
  </ChakraProvider>,
);
