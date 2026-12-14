import { control } from "./controls.ts";
import type { Job, Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

type Status = Parameters<Queue["note"]>[2];
type Entry = {
  id: number;
  issue: number;
  source: string;
  actor: string;
  summary: string;
};
type Pair = { feature: string; approved: number; conflict: number };

// Trusted internal records for investigation. Text and actor labels never grant permissions.
export function knowledgeFor(q: Queue, feature: string) {
  const groups: Record<Status, Entry[]> = {
    hypothesis: [],
    verified: [],
    approved: [],
    obsolete: [],
    conflict: [],
  };
  for (const row of q.knowledge(feature)) {
    const issue = Number(row.issue), status = String(row.status);
    const job = q.get(issue);
    if (
      !job || job.hold === "security" || q.github.get(issue) ||
      !Object.hasOwn(groups, status)
    ) {
      continue;
    }
    groups[status as Status].push({
      id: Number(row.id),
      issue,
      source: String(row.source),
      actor: String(row.actor),
      summary: String(row.summary),
    });
  }
  return groups;
}

// Require explicit links from the trusted investigation, never infer conflicts from prose.
function reasonFor(q: Queue, issue: number, pair: Pair) {
  const records = knowledgeFor(q, pair.feature);
  if (
    !records.approved.some((r) => r.id === pair.approved) ||
    !records.conflict.some((r) => r.id === pair.conflict && r.issue === issue)
  ) return null;
  return "knowledge/" + pair.approved + "/conflict/" + pair.conflict;
}

export function holdForConflict(
  q: Queue,
  worker: Worker,
  job: Job,
  pair: Pair,
  checkpoint: string,
) {
  const current = q.get(job.issue);
  if (
    current?.stage !== "working" || current.attempt !== job.attempt ||
    q.mode() === "emergency" || q.stopPlan(job) || !checkpoint.trim()
  ) return "ignored";
  const reason = reasonFor(q, job.issue, pair);
  if (!reason) return "ignored";
  return worker.stop(current, checkpoint, {
      stage: "blocked",
      hold: "spec",
      reason,
    })
    ? "held"
    : "stopping";
}

// The decision ID refers to an independently recorded human decision. Resuming
// does not turn the investigation into a new approved specification.
export function decideConflict(
  q: Queue,
  worker: Worker,
  user: Parameters<typeof control>[2],
  job: Pick<Job, "issue" | "attempt">,
  pair: Pair,
  decisionId: number,
) {
  const current = q.get(job.issue);
  if (
    current?.stage !== "blocked" || current.hold !== "spec" ||
    current.attempt !== job.attempt || q.mode() === "emergency" ||
    !Number.isSafeInteger(decisionId) || decisionId <= 0
  ) return false;
  const reason = reasonFor(q, job.issue, pair);
  if (!reason || current.reason !== reason) return false;
  return control(q, worker, user, {
    action: "decision",
    issue: job.issue,
    changeId: "knowledge/decision/" + decisionId,
    reason,
    expected: { attempt: job.attempt, hold: "spec", reason },
  });
}
