import {
  type Execution,
  sameSelector,
  type SchedulingInputs,
  type Selector,
} from "./formal_sources.ts";
import { githubJson, type GitHubTransport } from "./github_http.ts";
import { REPO } from "./queue.ts";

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
function agrees(
  run: unknown,
  p: WorkflowBinding,
  history: Map<number, Execution>,
) {
  if (!record(run) || typeof run.id !== "number") return false;
  const expected = history.get(run.id);
  if (
    !expected || run.workflow_id !== p.workflowId ||
    run.run_attempt !== expected.attempt ||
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
  history.delete(run.id);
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

// One complete bounded page per workflow and head. No success filter, no
// following Link URLs and no fallback to the last passing attempt.
export function githubWorkflowRuns(
  request: GitHubTransport,
  bindings: readonly WorkflowBinding[],
  approved: SchedulingInputs["runs"],
): SchedulingInputs["runs"] {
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
      if (latest.size > 100) return incomplete();
      const response = await githubJson(
        (req) => {
          signal.throwIfAborted();
          return request(
            new Request(req, { signal: AbortSignal.any([signal, req.signal]) }),
          );
        },
        "/actions/workflows/" + p.workflowId + "/runs?head_sha=" + p.sha +
          "&event=pull_request&per_page=100",
      );
      if (
        signal.aborted || !record(response) ||
        response.total_count !== latest.size ||
        !Array.isArray(response.workflow_runs) ||
        response.workflow_runs.length !== latest.size ||
        !response.workflow_runs.every((run) => agrees(run, p, latest)) ||
        latest.size !== 0
      ) return incomplete();
      return history;
    } catch {
      return incomplete();
    }
  };
}
