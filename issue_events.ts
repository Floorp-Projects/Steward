import { type Queue, REPO } from "./queue.ts";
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
