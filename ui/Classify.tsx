import { useState } from "react";
import { Button } from "@chakra-ui/react";

const labels = {
  recurrence: "再発",
  misclassification: "誤判定",
  other: "その他",
  regression: "回帰あり",
  clear: "回帰なし",
};
export type Classification = {
  previous: number;
  kind: "reopen" | "fix";
  outcome: keyof typeof labels | null;
};
export function Classify(
  { value, issue, event, disabled, send }: {
    value: Classification;
    issue: number;
    event: number;
    disabled: boolean;
    send: (command: string, previous: number, label: string) => void;
  },
) {
  const [choice, choose] = useState("");
  const title = "#" + issue +
    (value.kind === "fix" ? " 回帰判定" : " 再開理由");
  const allowed: (keyof typeof labels)[] = value.kind === "fix"
    ? ["regression", "clear"]
    : ["recurrence", "misclassification", "other"];
  return (
    <form
      className="classification"
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled && choice && choice !== value.outcome) {
          send(
            "/outcome #" + issue + " " + event + " " + choice,
            value.previous,
            title + "の記録",
          );
        }
      }}
    >
      <span>
        {value.kind === "fix" ? "回帰判定" : "再開理由"}{" "}
        {value.outcome ? labels[value.outcome] : "未分類"}
      </span>
      <select
        aria-label={title}
        disabled={disabled}
        value={choice}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="">選択してください</option>
        {allowed.map((k) => <option key={k} value={k}>{labels[k]}</option>)}
      </select>
      <Button
        type="submit"
        variant="outline"
        size="sm"
        disabled={disabled || !choice || choice === value.outcome}
      >
        {value.previous ? "訂正する" : "記録する"}
      </Button>
    </form>
  );
}
