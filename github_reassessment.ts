import { createHash } from "node:crypto";
import { readReply } from "./github_answers.ts";
import { deliveryTransport } from "./delivery_transport.ts";
import { bounded, githubJson, type GitHubTransport } from "./github_http.ts";
import { issueState, unchangedTransition } from "./github_reader.ts";
import {
  type ClosedTarget,
  type Queue,
  REPO,
  sameClosedTarget,
} from "./queue.ts";

export type ReassessmentReview =
  | Readonly<
    ClosedTarget & {
      repo: string;
      record: number;
      reason: "security";
      comment: number;
    }
  >
  | Readonly<
    ClosedTarget & {
      repo: string;
      record: number;
      event: number;
      followup?: FollowupProof;
      actor: number;
      reason:
        | "unrelated"
        | "recurrence"
        | "additional-info"
        | "regression"
        | "misclassification";
    }
  >
  | null;

// One trusted, append-only review register. Records are never supplied by
// webhook text. "latest" must include transitions within the same second.
export interface ReassessmentSource {
  botId: number;
  request: GitHubTransport;
  reviewed(
    record: number,
    signal: AbortSignal,
  ): ReassessmentReview | Promise<ReassessmentReview>;
  latest(issue: number, signal: AbortSignal): Promise<
    {
      repo: string;
      issue: number;
      action: string;
      actor: number;
      event: number;
      updatedAt: string;
    } | null
  >;
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

type FollowupProof = Readonly<
  { comment: number; digest: string; updatedAt: string }
>;
type Report = {
  closed_at?: string;
  closed_by?: { id: number; type: string };
  title?: string;
  body?: string | null;
  user?: { id: number; type: string };
};

// Compute a comparison value for independent review. Neither the report nor
// the comment is stored. Same-second changes still affect the digest.
export async function followupProof(
  q: Queue,
  target: ClosedTarget,
  comment: number,
  send: GitHubTransport,
) {
  const candidate = q.github.followups.get(comment);
  if (
    !candidate || candidate.issue !== target.issue ||
    candidate.intake !== target.intake
  ) return;
  const raw = await githubJson(send, "/issues/" + target.issue) as Report;
  return await compareFollowup(q, target, comment, send, raw);
}
async function compareFollowup(
  q: Queue,
  target: ClosedTarget,
  comment: number,
  send: GitHubTransport,
  raw: Report,
) {
  const c = q.github.followups.get(comment);
  const state = issueState(target.issue, raw);
  if (
    !c || c.issue !== target.issue || c.intake !== target.intake ||
    state.assigned || state.state !== "closed" ||
    state.updatedAt < target.updatedAt || state.updatedAt < c.seen ||
    state.updatedAt < c.updated ||
    raw.user?.type !== "User" || raw.user.id !== c.reporter ||
    typeof raw.title !== "string" || !raw.title.trim() ||
    !(raw.body === null || typeof raw.body === "string")
  ) return;
  if (!closureMatches(raw, target)) return;
  const body = await readReply(send, c);
  const now = q.closedTarget(target.issue);
  if (!now || !sameClosedTarget(now, target)) return;
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify([
    "closed-comment-v1",
    REPO,
    target.issue,
    target.intake,
    c.reporter,
    c.comment,
    c.version,
    c.created,
    c.updated,
    state.updatedAt,
    target.closedAt,
    raw.closed_by?.type,
    raw.closed_by?.id,
    raw.title,
    raw.body,
    body,
  ])).digest("hex");
  return { digest, comment, updatedAt: state.updatedAt };
}
// A later comment changes Issue.updated_at, never the close event.
function closureMatches(raw: Report, target: ClosedTarget) {
  return raw.closed_at === undefined
    ? target.updatedAt === target.closedAt
    : raw.closed_at === target.closedAt;
}
function sameProof(a?: FollowupProof, b?: FollowupProof) {
  return a === undefined
    ? b === undefined
    : !!b && a.comment === b.comment && a.updatedAt === b.updatedAt &&
      a.digest === b.digest;
}

export async function reassessClosed(
  q: Queue,
  issue: number,
  record: number,
  source: ReassessmentSource,
  stop?: AbortSignal,
) {
  const target = q.closedTarget(issue);
  const { botId } = source;
  if (!target || !positive(record) || !positive(botId) || stop?.aborted) {
    return "held";
  }
  try {
    const current = () => {
      const now = q.closedTarget(issue);
      return !!now && sameClosedTarget(now, target);
    };
    const read = async () => {
      const value = await bounded(
        async (signal) => await source.reviewed(record, signal),
        stop,
      );
      if (
        !value || stop?.aborted || !current() || source.botId !== botId ||
        value.repo !== REPO || value.record !== record ||
        !sameClosedTarget(value, target)
      ) return null;
      return { ...value };
    };
    // A newly reported private concern takes precedence over any proposal.
    const isolate = (comment: number) =>
      positive(comment) && q.github.quarantineFollowup(target, comment)
        ? "isolated" as const
        : "held" as const;
    const review = await read();
    if (!review || stop?.aborted || !current()) return "held";
    if (review.reason === "security") return isolate(review.comment);
    const proof = review.followup === undefined
      ? undefined
      : { ...review.followup };
    if (proof ? !positive(proof.comment) : q.github.followups.active(issue)) {
      return "held";
    }
    const human = target.ownedEvent === null;
    if (
      !positive(review.actor) || !positive(review.event) ||
      (human
        ? review.actor === botId
        : review.actor !== botId || review.event !== target.ownedEvent)
    ) return "held";
    const send = stop
      ? deliveryTransport(source.request, stop, current)
      : source.request;
    const raw = await githubJson(send, "/issues/" + issue) as Report;
    const state = issueState(issue, raw);
    if (
      stop?.aborted || !current() || state.state !== "closed" ||
      state.assigned ||
      state.updatedAt !== (proof?.updatedAt ?? target.updatedAt) ||
      !closureMatches(raw, target) || raw.closed_by?.id !== review.actor ||
      raw.closed_by.type !== (human ? "User" : "Bot")
    ) return "held";
    if (
      proof &&
      !sameProof(
        proof,
        await compareFollowup(q, target, proof.comment, send, raw),
      )
    ) return "held";
    const latest = await bounded(
      (signal) => source.latest(issue, signal),
      stop,
    );
    if (!latest || stop?.aborted || !current()) return "held";
    if (proof) {
      if (
        !sameProof(proof, await followupProof(q, target, proof.comment, send))
      ) return "held";
    } else if (
      !unchangedTransition(
        issue,
        raw,
        await githubJson(send, "/issues/" + issue),
      )
    ) return "held";
    if (!current() || stop?.aborted) return "held";
    const confirmed = await read();
    if (
      !confirmed || stop?.aborted || !current()
    ) return "held";
    if (confirmed.reason === "security") return isolate(confirmed.comment);
    if (
      latest.repo !== REPO ||
      latest.issue !== issue ||
      latest.updatedAt !== target.closedAt ||
      latest.actor !== review.actor || latest.action !== "closed" ||
      latest.event !== review.event ||
      confirmed.actor !== review.actor || confirmed.event !== review.event ||
      confirmed.reason !== review.reason ||
      !sameProof(proof, confirmed.followup)
    ) return "held";
    if (confirmed.reason === "unrelated") {
      return proof && q.dismissFollowup(target, record, proof.comment)
        ? "dismissed"
        : "held";
    }
    if (!q.applyReassessment(target, record, review.reason, state.updatedAt)) {
      return "held";
    }
    return human ? "proposed" : "queued";
  } catch {
    return "held";
  }
}
