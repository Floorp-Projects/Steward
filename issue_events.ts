import { type Locale, questionText, type Topic } from "./public_reply.ts";
import type { AnswerProof } from "./github_answer_store.ts";
import { type Job, type Queue, REPO } from "./queue.ts";
import type { Worker } from "./worker.ts";

// A trusted timeline reader supplies a monotonically ordered revision per Issue.
// Raw webhook delivery IDs and user-written text cannot establish this order.
export function observeHumanState(
  q: Queue,
  worker: Worker,
  event: {
    repo: string;
    issue: number;
    actor: "human" | "bot";
    state: "open" | "closed";
    revision: number;
  },
) {
  if (
    event.repo !== REPO || event.actor !== "human" ||
    !Number.isSafeInteger(event.issue) || event.issue <= 0 ||
    !["open", "closed"].includes(event.state) ||
    !Number.isSafeInteger(event.revision) || event.revision <= 0
  ) return false;
  const changed = q.observeHumanState(event.issue, event.state, event.revision);
  const job = changed ? q.get(event.issue) : undefined;
  if (job?.hold === "human-closed" && job.stage === "working") {
    worker.recover();
  }
  return changed;
}

export function askReporter(
  worker: Worker,
  job: Job,
  checkpoint: string,
  locale: Locale,
  topic: Topic,
) {
  const reason = "ask/" + locale + "/" + topic;
  if (!questionText(reason)) return false;
  return worker.stop(job, checkpoint, { stage: "reporter", reason });
}

// Only the verified adapter supplies the reporter identity and relation to a specific
// published question. The incoming text is not part of the contract or audit trail.
export function answerReporter(q: Queue, event: {
  repo: string;
  issue: number;
  actor: "human" | "bot";
  reporterId: number;
  authorId: number;
  commentId: number;
  question: number;
  classification: "normal" | "security" | "assigned";
}, proof?: AnswerProof) {
  if (
    event.repo !== REPO || event.actor !== "human" ||
    event.classification !== "normal" ||
    event.authorId !== event.reporterId ||
    ![event.issue, event.authorId, event.commentId, event.question].every((n) =>
      Number.isSafeInteger(n) && n > 0
    )
  ) return false;
  return q.reporterResponse(
    event.issue,
    event.commentId,
    event.question,
    proof,
  );
}

// A trusted fresh Issue snapshot must show that the original human owner left.
export function releaseAssignment(q: Queue, event: {
  repo: string;
  issue: number;
  revision: number;
  changeId: number;
  state: "open" | "closed";
  assigned: boolean;
  classification: "normal" | "security" | "assigned";
}) {
  if (
    event.repo !== REPO || event.state !== "open" || event.assigned !== false ||
    event.classification !== "normal" ||
    ![event.issue, event.revision, event.changeId].every((n) =>
      Number.isSafeInteger(n) && n > 0
    )
  ) return false;
  return q.assignmentReleased(event.issue, event.revision, event.changeId);
}

// The trusted integration maps a review to the current PR and resolves conflicts
// from current mergeability. A comment, approval or merge is never a change request.
export function observeReview(q: Queue, event: {
  repo: string;
  issue: number;
  sha: string;
  attempt: number;
  eventId: number;
  reason: "changes-requested" | "conflict";
}) {
  if (
    event.repo !== REPO ||
    ![event.issue, event.attempt, event.eventId].every((n) =>
      Number.isSafeInteger(n) && n > 0
    ) ||
    !/^[0-9a-f]{40}$/.test(event.sha) ||
    !["changes-requested", "conflict"].includes(event.reason)
  ) return false;
  return q.reviewChange(
    event.issue,
    event.attempt,
    event.sha,
    event.reason,
    event.eventId,
  );
}
