import {
  type Execution,
  sameSelector,
  type SchedulingInputs,
  type Selector,
} from "./formal_sources.ts";
import { actionPages, pageLimit } from "./github_action_pages.ts";
import type { GitHubTransport } from "./github_http.ts";
import { type Queue, REPO } from "./queue.ts";

// Approved outside the candidate PR. Actions does not attest to the policy
// revision, case semantics or enforce mode. Retain that independent history.
export type WorkflowBinding = Selector & {
  repositoryId: number;
  workflowId: number;
  headRepositoryId: number;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
function observed(
  run: unknown,
  p: WorkflowBinding,
  attempts: Map<number, number>,
) {
  if (
    !record(run) || typeof run.id !== "number" || !positive(run.id) ||
    attempts.has(run.id) ||
    typeof run.run_attempt !== "number" || !positive(run.run_attempt)
  ) return false;
  if (
    run.workflow_id !== p.workflowId ||
    run.event !== "pull_request" || run.head_sha !== p.sha ||
    !record(run.repository) || run.repository.id !== p.repositoryId ||
    run.repository.full_name !== REPO ||
    !record(run.head_repository) ||
    run.head_repository.id !== p.headRepositoryId ||
    !Array.isArray(run.pull_requests) || run.pull_requests.length !== 1
  ) return false;
  const pr = run.pull_requests[0];
  if (
    !record(pr) || pr.number !== p.pr || !record(pr.head) ||
    pr.head.sha !== p.sha ||
    !record(pr.head.repo) || pr.head.repo.id !== p.headRepositoryId ||
    !record(pr.base) || !record(pr.base.repo) ||
    pr.base.repo.id !== p.repositoryId
  ) return false;
  attempts.set(run.id, run.run_attempt);
  return true;
}
function agrees(run: unknown, history: Map<number, Execution>) {
  if (!record(run) || typeof run.id !== "number") return false;
  const expected = history.get(run.id);
  if (!expected || run.run_attempt !== expected.attempt) return false;
  if (run.status === "completed") {
    if (run.conclusion === "success") return expected.status === "passed";
    return (run.conclusion === "failure" || run.conclusion === "timed_out") &&
      expected.status === "failed";
  }
  return run.conclusion === null && expected.status === "pending" &&
    ["requested", "queued", "pending", "waiting", "in_progress"].includes(
      String(run.status),
    ) && typeof run.status === "string";
}

// Complete bounded listing per workflow and head. No success filter, no
// following Link URLs and no fallback to the last passing attempt.
export function githubWorkflowRuns(
  q: Queue,
  request: GitHubTransport,
  bindings: readonly WorkflowBinding[],
  approved: SchedulingInputs["runs"],
  options: { maxPages?: number } = {},
): SchedulingInputs["runs"] {
  const limit = pageLimit(options.maxPages);
  const policies = structuredClone(bindings);
  const incomplete = () => ({ complete: false, executions: [] });
  return async (selector, signal) => {
    const matching = policies.filter((p) => sameSelector(p, selector));
    const p = matching[0];
    if (
      signal.aborted || matching.length !== 1 || p.repo !== REPO ||
      !positive(p.issue) || !positive(p.pr) ||
      !positive(p.repositoryId) || !positive(p.workflowId) ||
      !positive(p.headRepositoryId) ||
      typeof p.sha !== "string" || !/^[0-9a-f]{40}$/.test(p.sha)
    ) return incomplete();
    try {
      const history = structuredClone(
        await approved(Object.freeze({ ...selector }), signal),
      );
      if (
        signal.aborted || history.complete !== true ||
        !Array.isArray(history.executions) || !history.executions.length
      ) return incomplete();
      const latest = new Map<number, Execution>();
      const attempts = new Set<string>();
      for (const run of history.executions) {
        const key = run.runId + "/" + run.attempt;
        if (
          !sameSelector(run, p) || !positive(run.runId) ||
          !positive(run.attempt) || attempts.has(key)
        ) return incomplete();
        attempts.add(key);
        const prev = latest.get(run.runId);
        if (!prev || run.attempt > prev.attempt) latest.set(run.runId, run);
      }
      if (latest.size > 1000) return incomplete();
      const approvedCurrent = q.observeWorkflowAttempts(
        p,
        new Map(Array.from(latest, ([id, r]) => [id, r.attempt])),
      );
      if (latest.size > 100 * limit) return incomplete();
      const rows = await actionPages(
        request,
        "/actions/workflows/" + p.workflowId + "/runs?head_sha=" + p.sha +
          "&event=pull_request&per_page=100",
        p.repositoryId,
        "workflow_runs",
        limit,
        signal,
        (page, count) => {
          const seen = new Map<number, number>();
          if (!page.every((run) => observed(run, p, seen))) {
            throw Error("Unbound execution");
          }
          // Persist a newer attempt even when a later page fails or changes.
          // This subset can only fence older attempts; never authorize from it.
          q.observeWorkflowAttempts(p, seen, count);
        },
      );
      const observedAttempts = new Map<number, number>();
      if (
        signal.aborted || !rows.every((run) =>
          observed(run, p, observedAttempts)
        ) ||
        !q.observeWorkflowAttempts(p, observedAttempts) ||
        !approvedCurrent || observedAttempts.size !== latest.size ||
        !rows.every((run) => agrees(run, latest))
      ) return incomplete();
      return history;
    } catch {
      return incomplete();
    }
  };
}
