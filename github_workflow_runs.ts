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
  nonpassing: Set<number>,
) {
  if (
    !record(run) || typeof run.id !== "number" || !positive(run.id) ||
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
  const prior = attempts.get(run.id);
  if (prior === undefined || run.run_attempt > prior) nonpassing.delete(run.id);
  if (
    run.run_attempt >= (prior ?? 0) && run.status === "completed" &&
    typeof run.conclusion === "string" && run.conclusion.length > 0 &&
    run.conclusion !== "success"
  ) nonpassing.add(run.id);
  attempts.set(run.id, Math.max(prior ?? 0, run.run_attempt));
  return prior === undefined;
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
    // Collect both sides independently. Either source can retire an older
    // attempt during an outage, but neither can establish success alone.
    // The API body is bounded independently of its reported count. Keep
    // the newest identifiable runs and the minimum known coverage even
    // when a malformed page or registry exceeds the supported listing size.
    function remember(
      attempts: Map<number, number>,
      nonpassing: Set<number>,
      total = attempts.size,
    ) {
      if (attempts.size > 1000) {
        const newest = Array.from(attempts).sort(([a], [b]) => b - a).slice(
          0,
          1000,
        );
        q.observeWorkflowAttempts(p, new Map(newest), total, nonpassing);
        return false;
      }
      return q.observeWorkflowAttempts(p, attempts, total, nonpassing);
    }
    const retain = (executions: readonly Execution[]) => {
      signal.throwIfAborted();
      const latest = new Map<number, Execution>();
      const attempts = new Set<string>();
      let valid = true;
      for (const run of executions) {
        if (
          !run || !sameSelector(run, p) || !positive(run.runId) ||
          !positive(run.attempt)
        ) {
          valid = false;
          continue;
        }
        const key = run.runId + "/" + run.attempt;
        if (attempts.has(key)) valid = false;
        attempts.add(key);
        const prev = latest.get(run.runId);
        if (!prev || run.attempt > prev.attempt) latest.set(run.runId, run);
      }
      if (!latest.size) return null;
      const nonpassing = new Set<number>();
      for (const run of executions) {
        if (
          run?.status === "failed" && sameSelector(run, p) &&
          latest.get(run.runId)?.attempt === run.attempt
        ) nonpassing.add(run.runId);
      }
      const current = remember(
        new Map(Array.from(latest, ([id, r]) => [id, r.attempt])),
        nonpassing,
      );
      return valid && current && latest.size <= 100 * limit ? latest : null;
    };
    const registry = async () => {
      const history = structuredClone(
        await approved(Object.freeze({ ...selector }), signal, retain),
      );
      if (signal.aborted || !Array.isArray(history.executions)) return null;
      const latest = retain(history.executions);
      return history.complete === true && latest ? { history, latest } : null;
    };
    function observePage(page: unknown[], count?: number) {
      signal.throwIfAborted();
      const seen = new Map<number, number>();
      const nonpassing = new Set<number>();
      let valid = true;
      for (const run of page) {
        if (!observed(run, p, seen, nonpassing)) valid = false;
      }
      // Do not attribute a mixed page's total to this PR.
      remember(
        seen,
        nonpassing,
        valid && count !== undefined ? count : seen.size,
      );
      if (!valid) throw Error("Unbound execution");
      return { attempts: seen, nonpassing };
    }
    const actions = async () => {
      const rows = await actionPages(
        request,
        "/actions/workflows/" + p.workflowId + "/runs?head_sha=" + p.sha +
          "&event=pull_request&per_page=100",
        p.repositoryId,
        "workflow_runs",
        limit,
        signal,
        observePage,
      );
      return { rows, ...observePage(rows, rows.length) };
    };
    try {
      const [a, b] = await Promise.allSettled([registry(), actions()]);
      if (
        signal.aborted || a.status !== "fulfilled" || !a.value ||
        b.status !== "fulfilled"
      ) return incomplete();
      const { history, latest } = a.value;
      const { rows, attempts, nonpassing } = b.value;
      // The other source or another process may have advanced while waiting.
      if (
        attempts.size !== latest.size || !rows.every((run) =>
          agrees(run, latest)
        ) ||
        !q.observeWorkflowAttempts(p, attempts, undefined, nonpassing)
      ) return incomplete();
      return history;
    } catch {
      return incomplete();
    }
  };
}
