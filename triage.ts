import type { Queue } from "./queue.ts";
import { receivedSeconds } from "./metrics.ts";

function ages(q: Queue, now: Date) {
  const at = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(at)) throw Error("Invalid observation time");
  const open = new Set(
    q.visibleJobs().filter((j) => j.stage !== "closed").map(
      (j) => j.issue,
    ),
  );
  const result = new Map<number, number>();
  const seen = new Set<number>();
  for (const { issue, event, ts, detail } of q.history()) {
    if (
      !open.has(Number(issue)) || (event !== "opened" && event !== "backlog")
    ) continue;
    if (seen.has(Number(issue))) {
      result.delete(Number(issue));
      continue;
    }
    seen.add(Number(issue));
    const start = receivedSeconds(ts, detail);
    if (start <= at) result.set(Number(issue), at - start);
  }
  return result;
}

// The observation window is supplied by the operator. Never change priority on age alone.
export function aging(q: Queue, thresholdSeconds: number, now = new Date()) {
  if (!Number.isSafeInteger(thresholdSeconds) || thresholdSeconds <= 0) {
    throw Error("Invalid threshold");
  }
  return [...ages(q, now)].filter(([, age]) => age >= thresholdSeconds)
    .map(([issue, ageSeconds]) => ({ issue, ageSeconds }))
    .sort((a, b) => b.ageSeconds - a.ageSeconds || a.issue - b.issue);
}

type Factors = {
  severity: string;
  impact: string;
  frequency: string;
  workaround: string;
  release: string;
};
type Judge = (
  f: Readonly<Factors & { ageSeconds: number }>,
) => { priority: number; reason: string };

// The local caller provides an approved decision procedure and reviewed, shareable summaries.
export function prioritize(
  q: Queue,
  issue: number,
  revision: number,
  facts: Factors,
  judge: Judge,
  now = new Date(),
) {
  const expectedMode = q.modeRevision();
  const j = q.get(issue);
  if (
    !j || j.stage !== "queued" || j.hold || j.manual !== null ||
    q.mode() !== "running" ||
    q.revision(issue) !== revision
  ) return false;
  const { severity, impact, frequency, workaround, release } = facts;
  if (
    ![severity, impact, frequency, workaround, release].every((v) =>
      typeof v === "string" && v.trim()
    )
  ) return false;
  const ageSeconds = ages(q, now).get(issue);
  if (ageSeconds === undefined) return false;
  const factors = Object.freeze({
    severity,
    impact,
    frequency,
    workaround,
    release,
    ageSeconds,
  });
  const { priority, reason } = judge(factors);
  if (
    !Number.isInteger(priority) || priority < 0 || priority > 4 ||
    typeof reason !== "string" || !reason.trim()
  ) return false;
  return q.rank(
    issue,
    priority,
    JSON.stringify({ factors, reason }),
    "agent",
    { expectedRevision: revision, expectedMode },
  );
}
