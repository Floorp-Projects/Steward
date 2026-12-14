import { FailureReview, type PendingChange } from "./FailureReview.tsx";
import { type PendingChoice, SpecChoice } from "./SpecChoice.tsx";
export type DecisionJob = {
  issue: number;
  attempt: number;
  hold: string | null;
  revision: number;
  question?: PendingChoice;
  change?: PendingChange;
};
export default function Decisions({ jobs, mode, locked, load }: {
  jobs: DecisionJob[];
  mode: string;
  locked: boolean;
  load: (command: string, revision: number, label: string) => void;
}) {
  return (
    <>
      {jobs.map((j) =>
        j.question && (
          <SpecChoice
            key={j.issue + "/" + j.question.source + "/" + j.revision}
            question={j.question}
            issue={j.issue}
            revision={j.revision}
            disabled={locked || mode === "emergency"}
            send={load}
          />
        )
      )}
      {jobs.map((j) =>
        j.change && (
          <FailureReview
            key={j.issue + "/" + j.change.source + "/" + j.revision}
            change={j.change}
            issue={j.issue}
            revision={j.revision}
            hold={j.hold}
            attempt={j.attempt}
            disabled={locked || mode !== "running"}
            send={load}
          />
        )
      )}
    </>
  );
}
