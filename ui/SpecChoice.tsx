import { reasonProblem } from "./decision_input.ts";
import { useState } from "react";
import { Button } from "@chakra-ui/react";

const topics = {
  compatibility: "互換性",
  specification: "仕様",
  retirement: "廃止",
  downstream: "独自差分",
};
export type PendingChoice = {
  source: string;
  kind: keyof typeof topics;
  needsReconfirmation: boolean;
  options: { proposal: string; impact: string }[];
};
export function SpecChoice({ question, issue, revision, disabled, send }: {
  question: PendingChoice;
  issue: number;
  revision: number;
  disabled: boolean;
  send: (command: string, revision: number, label: string) => void;
}) {
  const [choice, select] = useState<number>();
  const [reason, explain] = useState("");
  const [confirmed, confirm] = useState(false);
  const title = "#" + issue + " " + topics[question.kind] + "の判断";
  const command = "/choose #" + issue + " " + question.source + " " + choice +
    " " + reason.trim();
  const problem = reasonProblem(command, reason);
  const valid = !disabled && choice !== undefined && reason.trim() &&
    !problem &&
    (!question.needsReconfirmation || confirmed);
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
          <legend>採用する案を選んでください。</legend>
          <div className="spec-options">
            {question.options.map(({ proposal, impact }, index) => (
              <label key={index}>
                <input
                  type="radio"
                  name="option"
                  checked={choice === index}
                  onChange={() =>
                    select(index)}
                />
                <span>
                  <strong>{proposal}</strong>
                  <span>影響&#x3000;{impact}</span>
                </span>
              </label>
            ))}
          </div>
          {question.needsReconfirmation && (
            <label className="spec-check">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => confirm(e.target.checked)}
              />変更後の仕様と案件の内容を再確認しました
            </label>
          )}
          <label>
            判断の理由<input
              type="text"
              value={reason}
              onChange={(e) => explain(e.target.value)}
              autoComplete="off"
              required
            />
          </label>
          {problem && <p role="alert">{problem}</p>}
        </fieldset>
        <div className="bar">
          <span>記録すると案件は着手待ちに戻ります。</span>
          <Button
            type="submit"
            size="md"
            bg="#08685f"
            color="white"
            _hover={{ bg: "#064e47" }}
            disabled={!valid}
          >
            判断を記録する
          </Button>
        </div>
      </form>
    </section>
  );
}
