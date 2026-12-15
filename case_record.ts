import type { Job, Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

// Trusted, publishable summaries only. A decision label is not an authorization.
function fields(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Case records are immutable within an attempt. Apply the same per-field
// rules before reserving a publication and when rendering a saved record.
export function caseText(value: unknown, limit = 10000): value is string {
  return typeof value === "string" && value.length <= limit &&
    value.trim() !== "" &&
    !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value);
}

function lines(value: unknown) {
  if (!Array.isArray(value) || !value.length) return null;
  const result: string[] = [];
  for (const line of value) {
    if (!caseText(line)) return null;
    result.push(line);
  }
  return result;
}

function baseline(input: unknown) {
  if (!fields(input)) return null;
  const { os, version, actual, expected, impact, reproduced, before } = input;
  const steps = lines(input.steps), criteria = lines(input.criteria);
  if (
    !caseText(os) || !caseText(version) || !steps || !caseText(actual) ||
    !caseText(expected) || !caseText(impact) ||
    typeof reproduced !== "boolean" ||
    !caseText(before) || !criteria
  ) return null;
  return {
    os,
    version,
    steps,
    actual,
    expected,
    impact,
    reproduced,
    before,
    criteria,
  };
}

function proposal(input: unknown) {
  if (!fields(input)) return null;
  const { cause, fix, after, risks, sha, regression } = input;
  if (
    !caseText(cause) || !caseText(fix) || !caseText(after) ||
    !caseText(risks) ||
    !caseText(sha) || !/^[0-9a-f]{40}$/.test(sha) || !caseText(regression) ||
    !Array.isArray(input.approaches)
  ) return null;
  const approaches = [];
  for (const item of input.approaches) {
    if (!fields(item)) return null;
    const { plan, accepted, reason, decidedBy } = item;
    if (
      !caseText(plan) || typeof accepted !== "boolean" || !caseText(reason) ||
      !caseText(decidedBy, 160)
    ) return null;
    approaches.push({ plan, accepted, reason, decidedBy });
  }
  if (!approaches.some((a) => a.accepted)) return null;
  return { cause, approaches, fix, after, risks, sha, regression };
}

export function recordBaseline(q: Queue, job: Job, input: unknown) {
  const record = baseline(input);
  return !!record && q.recordCase(job, "baseline", record);
}

export function recordProposal(q: Queue, job: Job, input: unknown) {
  const record = proposal(input);
  return !!record &&
    baseline(q.caseRecord(job, "baseline"))?.reproduced === true &&
    q.recordCase(job, "proposal", record);
}

export function submitProposal(
  q: Queue,
  worker: Worker,
  job: Job,
  checkpoint: string,
) {
  const current = q.get(job.issue);
  if (
    typeof checkpoint !== "string" || !checkpoint.trim() ||
    current?.stage !== "working" || current.hold ||
    current.attempt !== job.attempt || q.mode() === "emergency" ||
    q.stopPlan(current) ||
    !baseline(q.caseRecord(current, "baseline"))?.reproduced
  ) return false;
  const record = proposal(q.caseRecord(current, "proposal"));
  return !!record &&
    worker.stop(current, checkpoint, { stage: "qa", sha: record.sha });
}
