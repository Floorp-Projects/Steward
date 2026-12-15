import { lazy, type ReactNode, Suspense } from "react";
import { Button } from "@chakra-ui/react";
import { type Denial, denialReasons } from "./audit.ts";
import type { Classification } from "./Classify.tsx";
const events: Record<string, string> = {
  "intake-reviewed": "受付情報を照合",
  opened: "新規受付",
  claimed: "作業開始",
  baseline: "再現条件と受入条件を記録",
  proposal: "変更根拠を記録",
  "check-rerun": "必須 CI を再実行",
  "review-change": "レビュー指摘・競合で再調査",
  session: "セッション保存",
  closing: "クローズ後の終了確認中",
  "human-reopened": "担当者が再開",
  "reopen-proposed": "再開を提案",
  knowledge: "知識を記録",
  backlog: "既存案件を受付",
  resumed: "作業再開",
  "quota-restored": "契約枠の復活を確認",
  failure: "作業失敗",
  head: "変更を検出",
  expect: "検証を予約",
  result: "検証結果を記録",
  closed: "クローズを決定",
  reopened: "再調査を決定",
};
export type HistoryRows = {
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
type Panel = {
  name: (code: string) => string;
  busy: boolean;
  toggle: () => void;
  pager: ReactNode;
};
const Classify = lazy(() =>
  import("./Classify.tsx").then(({ Classify }) => ({ default: Classify }))
    .catch(() => ({
      default: () => (
        <p role="alert">
          判定フォームを読み込めません。再読み込みしてください。
        </p>
      ),
    }))
);

export function JobHistory(
  { history, name, busy, toggle, pager, all, more, canDecide, locked, load }:
    & Panel
    & Pick<HistoryRows, "history">
    & {
      all: boolean;
      more: boolean;
      canDecide: boolean;
      locked: boolean;
      load: (command: string, previous: number, label: string) => void;
    },
) {
  return (
    <section>
      <h2>
        処理履歴{" "}
        <Button
          variant="plain"
          colorPalette="teal"
          disabled={busy}
          onClick={toggle}
        >
          {all ? "折りたたむ" : more ? "履歴を開く →" : "すべて見る →"}
        </Button>
      </h2>
      {history.slice(all ? 0 : -5).reverse().map((h) => (
        <div className="row" key={h.id}>
          <time>{h.ts} UTC</time>
          <b>#{h.issue}</b>
          {Object.hasOwn(events, h.event) ? events[h.event] : name(h.event)}
          {h.classification && canDecide && (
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
      {all && pager}
    </section>
  );
}
export function AuditHistory(
  { audit, name, busy, toggle, pager, showAudit, older, priorities }:
    & Panel
    & Pick<HistoryRows, "audit">
    & {
      showAudit: boolean;
      older: boolean;
      priorities: string[];
    },
) {
  return (
    <section>
      <h2>
        操作履歴{(audit.length > 5 || older) && (
          <Button
            variant="plain"
            colorPalette="teal"
            disabled={busy}
            onClick={toggle}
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
      {showAudit && pager}
    </section>
  );
}
