import { reasonProblem } from "./decision_input.ts";
import { useState } from "react";
import { Button } from "@chakra-ui/react";

const kinds = {
  environment: "実行環境",
  implementation: "実装",
  reproduction: "再現条件",
};
export type PendingChange = {
  source: string;
  record: number;
  kind: keyof typeof kinds;
  summary: string;
};
export function RestartReview(
  { review, issue, revision, hold, attempt, disabled, send }: {
    review: { change: PendingChange } | { modeRevision: number };
    issue: number;
    revision: number;
    hold: string | null;
    attempt: number;
    disabled: boolean;
    send: (command: string, revision: number, label: string) => void;
  },
) {
  const [reason, explain] = useState("");
  const [confirmed, confirm] = useState(false);
  const change = "change" in review ? review.change : undefined;
  const title = "#" + issue +
    (change ? " 再試行の判断" : " 緊急停止後の再開判断");
  const command =
    ("change" in review
      ? "/retry #" + issue + " " + review.change.source
      : "/recover #" + issue + " " + attempt + " " + review.modeRevision) +
    " " + reason.trim();
  const problem = reasonProblem(command, reason);
  const valid = !disabled && confirmed && reason.trim() && !problem;
  return (
    <section className="spec-choice" aria-label={title}>
      <h2>{title}</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) send(command, revision, title);
        }}
      >
        <fieldset disabled={disabled}>
          <legend>
            {attempt} 回目で保留（{!change
              ? "緊急停止"
              : hold === "limit"
              ? "試行上限"
              : "同条件での失敗"}）
          </legend>
          {change
            ? (
              <>
                <strong>
                  {kinds[change.kind]}の変更（記録 {change.record}）
                </strong>
                <p>{change.summary}</p>
              </>
            )
            : (
              <p>
                作業環境の終了を確認しました。再開しても以前の失敗回数と履歴は残ります。
              </p>
            )}
          <label className="spec-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => confirm(e.target.checked)}
            />
            {change
              ? "変更記録と前回の失敗との関係を確認しました"
              : "停止原因と再開条件を確認済み"}
          </label>
          <label>
            {change ? "再試行の理由" : "再開の理由"}
            <input
              type="text"
              autoComplete="off"
              required
              value={reason}
              onChange={(e) => explain(e.target.value)}
            />
          </label>
          {problem && <p role="alert">{problem}</p>}
        </fieldset>
        <div className="bar">
          <span>
            {change
              ? "失敗回数をリセットし、着手待ちに戻します。"
              : "この案件だけを着手待ちに戻します。"}
          </span>
          <Button
            type="submit"
            size="md"
            bg="#08685f"
            color="white"
            _hover={{ bg: "#064e47" }}
            disabled={!valid}
          >
            {change ? "再試行を記録する" : "再開を記録する"}
          </Button>
        </div>
      </form>
    </section>
  );
}
