import { Button } from "@chakra-ui/react";
import { useState } from "react";
import { duration } from "./summary.ts";
import type { OutcomeReport } from "./outcome_types.ts";

function Values({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="review-times">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Month(
  { report, busy, change }: {
    report: OutcomeReport;
    busy: boolean;
    change: (month: string) => void;
  },
) {
  const active = report.start.slice(0, 7);
  function move(step: number) {
    const d = new Date(report.start);
    d.setUTCMonth(d.getUTCMonth() + step);
    change(d.toISOString().slice(0, 7));
  }
  const [latest, showLatest] = useState(false);
  const r = report.firstResponse;
  const { reopenReasons: reopen, regression: g } = latest
    ? report.followUp
    : report;
  return (
    <>
      <div className="period">
        <Button
          variant="outline"
          size="sm"
          disabled={busy || active === "1000-01"}
          onClick={() => move(-1)}
        >
          前月
        </Button>
        <strong aria-live="polite">{active} UTC</strong>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || active >= report.current}
          onClick={() => move(1)}
        >
          翌月
        </Button>
        {active !== report.current && (
          <Button
            size="sm"
            variant="plain"
            colorPalette="teal"
            disabled={busy}
            onClick={() => change("current")}
          >
            今月に戻る
          </Button>
        )}
      </div>
      <p>
        表示中の月に受け付けた案件、再開した回数、修正をマージした案件をそれぞれ集計します。{active ===
            report.current
          ? "今月は最終更新時点までです。"
          : "初回応答には翌月以降の返信を含みません。"}
      </p>
      {active !== report.current && (
        <label className="follow-up">
          <input
            type="checkbox"
            checked={latest}
            onChange={(e) => showLatest(e.target.checked)}
          />再開理由と回帰に翌月以降の判定・訂正を含める
        </label>
      )}
      <div className="flow">
        <div>
          <h3>GitHub での初回応答</h3>
          <Values
            rows={[
              ["時刻確認済み / 受付", r.count + " / " + r.eligible + " 件"],
              ["初回応答までの平均", duration(r.meanSeconds)],
              ["作業枠の占有（平均）", duration(r.meanWorkingSeconds)],
              ["待機（平均）", duration(r.meanWaitingSeconds)],
            ]}
          />
          <p>
            内訳を計測できた案件は {r.breakdownCount}{" "}
            件です。質問と完了・再開のコメントを対象にしています。
          </p>
          <p>
            受領未確認 {r.noReceipt} 件 ・ 応答時刻不明 {r.unknownTime}{" "}
            件 ・ 受付時刻不明で期間を判定できない案件は全体で {r.unknownIntake}
            {" "}
            件
          </p>
        </div>
        <div>
          <h3>完了後の再開理由</h3>
          <Values
            rows={[
              ["再開", reopen.total + " 回"],
              ["再発", reopen.recurrence + " 回"],
              ["誤判定", reopen.misclassification + " 回"],
              ["その他", reopen.other + " 回"],
              ["未分類", reopen.unclassified + " 回"],
            ]}
          />
        </div>
        <div>
          <h3>修正後の回帰</h3>
          <Values
            rows={[
              ["修正済み", g.fixed + " 件"],
              ["回帰あり", g.confirmed + " 件"],
              ["回帰なし", g.clear + " 件"],
              ["未分類", g.unclassified + " 件"],
              [
                "回帰率",
                g.rate === null
                  ? g.fixed ? "判定待ち" : "対象なし"
                  : new Intl.NumberFormat("ja-JP", {
                    style: "percent",
                    maximumFractionDigits: 2,
                  }).format(g.rate),
              ],
            ]}
          />
          <p>
            正式 QA
            とマージを確認した案件のうち、回帰した案件の割合です。未分類がある間は算出しません。
          </p>
        </div>
      </div>
    </>
  );
}

export function Outcomes(
  { data, busy, change }: {
    data?: OutcomeReport | null;
    busy: boolean;
    change: (month?: string) => void;
  },
) {
  const open = data !== undefined;
  return (
    <section className="outcomes">
      <h2>
        初回応答・再開・回帰
        <Button
          size="sm"
          variant="outline"
          aria-expanded={open}
          disabled={busy}
          onClick={() => change(open ? undefined : "current")}
        >
          {open ? "月別集計を閉じる" : "月別集計を開く"}
        </Button>
      </h2>
      {data === null && (
        <p className="notice">
          月別集計を取得できません。更新して再確認してください。
        </p>
      )}
      {data && (
        <Month key={data.start} report={data} busy={busy} change={change} />
      )}
    </section>
  );
}
