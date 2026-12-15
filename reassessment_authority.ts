import {
  githubObservation,
  type ObservationOptions,
} from "./github_observation.ts";
import type {
  ReassessmentReview,
  ReassessmentSource,
} from "./github_reassessment.ts";
import { timestamp } from "./github_time.ts";
import { REPO } from "./queue.ts";

function exact(row: unknown, fields: string[]): row is Record<string, unknown> {
  return !!row && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).length === fields.length &&
    fields.every((key) => Object.hasOwn(row, key));
}
function integer(value: unknown, min = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= min;
}

function reviewOf(row: unknown, record: number): ReassessmentReview {
  if (!row || typeof row !== "object" || !("reason" in row)) return null;
  const { reason } = row;
  const keys = [
    "issue",
    "revision",
    "modeRevision",
    "intake",
    "updatedAt",
    "closedAt",
    "ownedEvent",
    "followupRevision",
    "reason",
  ];
  if (reason === "security") keys.push("comment");
  else {
    keys.push("event", "actor");
    if (Object.hasOwn(row, "followup")) keys.push("followup");
  }
  if (!exact(row, keys)) return null;
  const {
    issue,
    revision,
    modeRevision,
    intake,
    updatedAt,
    closedAt,
    ownedEvent,
    followupRevision,
    comment,
    event,
    actor,
    followup,
  }: Record<string, unknown> = row;
  if (
    !integer(issue) || !integer(revision) || !integer(modeRevision, 0) ||
    !integer(intake) ||
    !timestamp(updatedAt) || !timestamp(closedAt) || closedAt > updatedAt ||
    (ownedEvent !== null && !integer(ownedEvent)) ||
    !integer(followupRevision, 0)
  ) return null;
  const target = {
    repo: REPO,
    record,
    issue,
    revision,
    modeRevision,
    intake,
    updatedAt,
    closedAt,
    ownedEvent,
    followupRevision,
  };
  if (reason === "security") {
    return integer(comment) ? { ...target, reason, comment } : null;
  }
  if (
    !integer(actor) || !integer(event) ||
    (reason !== "unrelated" && reason !== "recurrence" &&
      reason !== "additional-info" && reason !== "regression" &&
      reason !== "misclassification")
  ) return null;
  if (followup === undefined) {
    return reason === "unrelated" ? null : { ...target, actor, event, reason };
  }
  if (
    !exact(followup, ["comment", "digest", "updatedAt"]) ||
    !integer(followup.comment) || !timestamp(followup.updatedAt) ||
    typeof followup.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(followup.digest)
  ) return null;
  return {
    ...target,
    actor,
    event,
    reason,
    followup: {
      comment: followup.comment,
      digest: followup.digest,
      updatedAt: followup.updatedAt,
    },
  };
}

// The configured register supplies numbered reviews independently of Issue
// text. Only an explicit end-of-list may wrap the persisted sweep cursor.
export function reassessmentAuthority(options: ObservationOptions) {
  const read = githubObservation(options);
  const { botId, github: request } = options;
  const base = "/v1/reassessments/";
  const source: ReassessmentSource = {
    botId,
    request,
    async reviewed(record, signal) {
      const row = await read(base + "records/" + record, signal, { record }, [
        "review",
      ]);
      return reviewOf(row?.review, record);
    },
    async latest(issue, signal) {
      const row = await read(base + "latest/" + issue, signal, { issue }, [
        "action",
        "actor",
        "event",
        "updatedAt",
      ]);
      if (!row) return null;
      const { action, actor, event, updatedAt } = row;
      if (
        action !== "closed" || !integer(actor) || !integer(event) ||
        !timestamp(updatedAt)
      ) return null;
      return { repo: REPO, issue, action, actor, event, updatedAt };
    },
  };
  return {
    ...source,
    async next(after: number, signal: AbortSignal) {
      if (!integer(after, 0)) throw Error("Invalid review cursor");
      const row = await read(base + "after/" + after, signal, {}, [
        "after",
        "entry",
      ]);
      if (!row || row.after !== after) {
        throw Error("Review register unavailable");
      }
      const { entry } = row;
      if (entry === null) return null;
      if (
        !exact(entry, ["record", "issue"]) || !integer(entry.record) ||
        entry.record <= after || !integer(entry.issue)
      ) throw Error("Invalid review entry");
      return { record: entry.record, issue: entry.issue };
    },
  };
}
