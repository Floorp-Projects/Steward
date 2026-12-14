import { deliveryTransport } from "./delivery_transport.ts";
import { bounded, githubJson, type GitHubTransport } from "./github_http.ts";
import { issueState } from "./github_reader.ts";
import {
  type ClosedTarget,
  type Queue,
  REPO,
  sameClosedTarget,
} from "./queue.ts";

// One trusted, append-only review register. Records are never supplied by
// webhook text. "latest" must include transitions within the same second.
export interface ReassessmentSource {
  botId: number;
  request: GitHubTransport;
  reviewed(record: number):
    | Readonly<
      ClosedTarget & {
        repo: string;
        record: number;
        event: number;
        actor: number;
        reason:
          | "recurrence"
          | "additional-info"
          | "regression"
          | "misclassification";
      }
    >
    | null;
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
    const original = source.reviewed(record);
    if (!original) return "held";
    const review = { ...original };
    const human = target.ownedEvent === null;
    if (
      review.repo !== REPO || review.record !== record ||
      !sameClosedTarget(review, target) ||
      !positive(review.actor) || !positive(review.event) ||
      (human
        ? review.actor === botId
        : review.actor !== botId || review.event !== target.ownedEvent)
    ) return "held";
    const current = () => {
      const now = q.closedTarget(issue);
      return !!now && sameClosedTarget(now, target);
    };
    const send = stop
      ? deliveryTransport(source.request, stop, current)
      : source.request;
    const raw = await githubJson(send, "/issues/" + issue) as {
      closed_by?: { id: number; type: string };
    };
    const state = issueState(issue, raw);
    if (
      stop?.aborted || !current() || state.state !== "closed" ||
      state.assigned ||
      state.updatedAt !== target.updatedAt ||
      raw.closed_by?.id !== review.actor ||
      raw.closed_by.type !== (human ? "User" : "Bot")
    ) return "held";
    const latest = await bounded(
      (signal) => source.latest(issue, signal),
      stop,
    );
    const confirmed = source.reviewed(record);
    if (
      stop?.aborted || latest?.repo !== REPO || latest.issue !== issue ||
      latest.updatedAt !== target.updatedAt ||
      latest.actor !== review.actor || latest.action !== "closed" ||
      latest.event !== review.event ||
      source.botId !== botId ||
      !confirmed || !sameClosedTarget(confirmed, target) ||
      confirmed.record !== record || confirmed.repo !== REPO ||
      confirmed.actor !== review.actor || confirmed.event !== review.event ||
      confirmed.reason !== review.reason
    ) return "held";
    if (!q.applyReassessment(target, record, review.reason)) return "held";
    return human ? "proposed" : "queued";
  } catch {
    return "held";
  }
}
