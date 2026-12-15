import {
  type PendingChange,
  RestartReview,
  type WorkspaceReview,
} from "./FailureReview.tsx";
import { type PendingChoice, SpecChoice } from "./SpecChoice.tsx";
export type DecisionJob = {
  issue: number;
  attempt: number;
  hold: string | null;
  revision: number;
  question?: PendingChoice;
  change?: PendingChange;
  workspaceReview?: WorkspaceReview;
  emergencyReview?: boolean;
};
export default function Decisions({ jobs, mode, modeRevision, locked, load }: {
  jobs: DecisionJob[];
  mode: string;
  modeRevision: number;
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
        (j.change || j.workspaceReview || j.emergencyReview) && (
          <RestartReview
            key={j.issue + "/" +
              (j.change?.source ?? j.workspaceReview?.source ?? modeRevision) +
              "/" +
              j.revision}
            review={j.change
              ? { change: j.change }
              : j.workspaceReview
              ? { workspace: j.workspaceReview }
              : { modeRevision }}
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
