import type { Job, Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

// Trusted, publishable summaries only. A decision label is not an authorization.
function fields(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function lines(value: unknown) {
  if (!Array.isArray(value) || !value.length) return null;
  const result: string[] = [];
  for (const line of value) {
    if (!text(line)) return null;
    result.push(line);
  }
  return result;
}

function baseline(input: unknown) {
  if (!fields(input)) return null;
  const { os, version, actual, expected, impact, reproduced, before } = input;
  const steps = lines(input.steps), criteria = lines(input.criteria);
  if (
    !text(os) || !text(version) || !steps || !text(actual) ||
    !text(expected) || !text(impact) || typeof reproduced !== "boolean" ||
    !text(before) || !criteria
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
    !text(cause) || !text(fix) || !text(after) || !text(risks) ||
    !text(sha) || !/^[0-9a-f]{40}$/.test(sha) || !text(regression) ||
    !Array.isArray(input.approaches)
  ) return null;
  const approaches = [];
  for (const item of input.approaches) {
    if (!fields(item)) return null;
    const { plan, accepted, reason, decidedBy } = item;
    if (
      !text(plan) || typeof accepted !== "boolean" || !text(reason) ||
      !text(decidedBy)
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
    !text(checkpoint) || current?.stage !== "working" || current.hold ||
    current.attempt !== job.attempt || q.mode() === "emergency" ||
    q.stopPlan(current) ||
    !baseline(q.caseRecord(current, "baseline"))?.reproduced
  ) return false;
  const record = proposal(q.caseRecord(current, "proposal"));
  return !!record &&
    worker.stop(current, checkpoint, { stage: "qa", sha: record.sha });
}
