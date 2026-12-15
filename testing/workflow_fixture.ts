import { formalRegistry } from "../formal_registry.ts";
import type { WorkflowBinding } from "../github_workflow_runs.ts";
import { REPO } from "../queue.ts";
import type { Execution } from "../formal_sources.ts";
export const sha = "a".repeat(40);
export const binding: WorkflowBinding = {
  repo: REPO,
  issue: 4,
  pr: 5,
  sha,
  authority: "release",
  workflow: "qa",
  revision: "1",
  check: null,
  repositoryId: 7,
  headRepositoryId: 9,
  workflowId: 11,
};
export const current: Execution = {
  ...binding,
  runId: 20,
  attempt: 2,
  status: "passed",
  mode: "enforce",
};
export const row = {
  id: 20,
  run_attempt: 2,
  workflow_id: 11,
  event: "pull_request",
  head_sha: sha,
  repository: { id: 7, full_name: REPO },
  head_repository: { id: 9 },
  pull_requests: [{
    number: 5,
    head: { sha, repo: { id: 9 } },
    base: { repo: { id: 7 } },
  }],
  status: "completed",
  conclusion: "success",
};
export function interruptedRegistry(
  onNext: () => never,
  target = binding,
  runId = current.runId,
) {
  const { repo, issue, ...identity } = target;
  const plan = {
    authority: "qa",
    origin: "https://qa.invalid",
    timeoutMs: 2000,
    maxAgeMs: 5000,
    request: (req: Request) => {
      const page = Number(req.url.split("/").at(-1));
      if (page === 2) return onNext();
      const observed = Date.now();
      return Promise.resolve(
        Response.json({
          repo,
          issue,
          authority: "qa",
          nonce: req.headers.get("X-Steward-Nonce"),
          observed,
          expires: observed + 3000,
          value: {
            ...identity,
            batch: "synthetic",
            page,
            pages: 2,
            complete: true,
            executions: [{
              runId,
              attempt: 3,
              mode: "enforce",
              status: "failed",
            }],
          },
        }),
      );
    },
  };
  return formalRegistry({
    plan,
    results: { ...plan, authority: "results" },
    index: { ...plan, authority: "index" },
  }, [target]).runs;
}
