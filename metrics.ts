import type { Job, Queue } from "./queue.ts";

// SQLite CURRENT_TIMESTAMP is UTC without a zone suffix.
function seconds(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
  ) return NaN;
  const iso = value.replace(" ", "T") + ".000Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso
    ? ms / 1000
    : NaN;
}

function field(detail: unknown, key: "received" | "stage"): unknown {
  try {
    return JSON.parse(String(detail))?.[key];
  } catch {
    return undefined;
  }
}

function bucket() {
  return { open: 0, oldestSeconds: null as number | null, unknownAge: 0 };
}

export function receivedSeconds(ts: unknown, detail: unknown) {
  const time = seconds(ts);
  const start = detail === "" ? time : seconds(field(detail, "received"));
  return start <= time ? start : NaN;
}

// Current queue, lifetime counters. "now" is the observation time, not an
// instruction to reconstruct historical queue membership.
export function metrics(q: Queue, now = new Date()) {
  return queueMetrics(q.visibleJobs(), q.history(), now);
}

export function queueMetrics(
  jobs: readonly Pick<Job, "issue" | "backlog" | "stage">[],
  events: Iterable<Record<string, unknown>>,
  now = new Date(),
) {
  const until = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(until)) throw Error("Invalid observation time");
  const newIssues = bucket(), backlog = bucket();
  const cases = new Map(
    jobs.map((j) => [
      j.issue,
      {
        group: j.backlog ? backlog : newIssues,
        open: j.stage !== "closed",
        opened: false,
        received: NaN,
        last: NaN,
        claimed: null as number | null,
        working: 0,
        qa: false,
        reviewed: null as number | null,
      },
    ]),
  );
  let postQaClaims = 0, resumed = 0, reopened = 0;
  let count = 0, elapsed = 0, occupied = 0;
  for (const { issue, event, ts, detail } of events) {
    const row = cases.get(Number(issue));
    if (!row) continue;
    if (event === "resumed") resumed++;
    if (event === "reopened" || event === "human-reopened") reopened++;
    if (event === "claimed" && row.qa) postQaClaims++;
    if (event === "qa") row.qa = true;
    if (event === "opened" || event === "backlog") {
      // Direct intake and pre-timestamp rows only record their queue entry.
      row.received = row.opened ? NaN : receivedSeconds(ts, detail);
      row.opened = true;
      row.last = seconds(ts);
      continue;
    }
    if (row.reviewed !== null) continue;
    const time = seconds(ts);
    // Incomplete or reversed intervals cannot establish working vs waiting time.
    if (!(time >= row.last)) row.working = NaN;
    row.last = time;
    if (event === "claimed") {
      if (row.claimed !== null) row.working = NaN;
      row.claimed = time;
    } else if (
      ["qa", "blocked", "reporter", "failure", "human-closed"].includes(
        String(event),
      )
    ) {
      // A human close can arrive outside working time, as can a QA failure.
      if (row.claimed !== null) {
        row.working += time - row.claimed;
        row.claimed = null;
      } else if (event === "qa" || event === "reporter") row.working = NaN;
    } else if (event === "result" && field(detail, "stage") === "review") {
      // Later QA can count towards retries, never towards this first review.
      row.reviewed = row.qa && row.claimed === null ? time : NaN;
    }
  }
  // Check the entire history for conflicting intake before counting a review.
  for (
    const { group, open, received, reviewed, working } of cases
      .values()
  ) {
    if (reviewed !== null) {
      const duration = reviewed - received;
      if (
        reviewed <= until && working >= 0 &&
        working <= duration
      ) {
        count++;
        elapsed += duration;
        occupied += working;
      }
    }
    if (!open) continue;
    group.open++;
    if (received <= until) {
      group.oldestSeconds = Math.max(
        group.oldestSeconds ?? 0,
        until - received,
      );
    } else group.unknownAge++;
  }
  const mean = (value: number) => count ? value / count : null;
  return {
    newIssues,
    backlog,
    firstReview: {
      count,
      meanSeconds: mean(elapsed),
      meanWorkingSeconds: mean(occupied),
      meanWaitingSeconds: mean(elapsed - occupied),
    },
    postQaClaims,
    resumed,
    reopened,
  };
}
