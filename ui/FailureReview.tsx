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
export function FailureReview(
  { change, issue, revision, hold, attempt, disabled, send }: {
    change: PendingChange;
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
  const title = "#" + issue + " 再試行の判断";
  const command = "/retry #" + issue + " " + change.source + " " +
    reason.trim();
  const long = new TextEncoder().encode(command).length > 256;
  const invalid = /[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u.test(reason);
  const valid = !disabled && confirmed && reason.trim() && !long && !invalid;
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
            {attempt}{" "}
            回目で保留（{hold === "limit" ? "試行上限" : "同条件での失敗"}）
          </legend>
          <strong>{kinds[change.kind]}の変更（記録 {change.record}）</strong>
          <p>{change.summary}</p>
          <label className="spec-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => confirm(e.target.checked)}
            />変更記録と前回の失敗との関係を確認しました
          </label>
          <label>
            再試行の理由<input
              type="text"
              autoComplete="off"
              required
              value={reason}
              onChange={(e) => explain(e.target.value)}
            />
          </label>
          {long && <p role="alert">理由を短くしてください。</p>}
          {invalid && <p role="alert">理由に使用できない文字があります。</p>}
        </fieldset>
        <div className="bar">
          <span>失敗回数をリセットし、着手待ちに戻します。</span>
          <Button
            type="submit"
            size="md"
            bg="#08685f"
            color="white"
            _hover={{ bg: "#064e47" }}
            disabled={!valid}
          >
            再試行を記録する
          </Button>
        </div>
      </form>
    </section>
  );
}
