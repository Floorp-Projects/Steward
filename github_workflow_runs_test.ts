import {
  githubWorkflowRuns,
  type WorkflowBinding,
} from "./github_workflow_runs.ts";
import { REPO } from "./queue.ts";
import type { Execution } from "./formal_sources.ts";

const sha = "a".repeat(40);
const binding: WorkflowBinding = {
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
const current: Execution = {
  ...binding,
  runId: 20,
  attempt: 2,
  status: "passed",
  mode: "enforce",
};
const row = {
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
function check(value: unknown): asserts value {
  if (!value) throw Error("unexpected workflow history");
}

Deno.test("Actions は不完全な一覧、対象違い、失効した成功や未知の結論を採用しない", async () => {
  const stop = new AbortController();
  for (
    const patch of [
      { id: 21 },
      { run_attempt: 1 },
      { run_attempt: 3 },
      { event: "push" },
      { head_sha: "b".repeat(40) },
      { workflow_id: 12 },
      { repository: { id: 8, full_name: REPO } },
      { head_repository: { id: 7 } },
      { pull_requests: [] },
      { pull_requests: [...row.pull_requests, ...row.pull_requests] },
      { pull_requests: [{ ...row.pull_requests[0], number: 6 }] },
      {
        pull_requests: [{
          ...row.pull_requests[0],
          head: { sha, repo: { id: 8 } },
        }],
      },
      { status: "queued", conclusion: null },
      { conclusion: "failure" },
      { conclusion: "skipped" },
      { conclusion: "cancelled" },
      { conclusion: "neutral" },
    ]
  ) {
    const read = githubWorkflowRuns(
      () =>
        Promise.resolve(
          Response.json({
            total_count: 1,
            workflow_runs: [{ ...row, ...patch }],
          }),
        ),
      [binding],
      () => Promise.resolve({ complete: true, executions: [current] }),
    );
    check(!(await read(binding, stop.signal)).complete);
  }
  for (
    const res of [
      Response.json({ total_count: 2, workflow_runs: [row] }),
      Response.json({ total_count: 1, workflow_runs: [] }),
      Response.json({ total_count: 1, workflow_runs: [row] }, {
        headers: { Link: '<https://example.invalid/>; rel="next"' },
      }),
      Response.json({ total_count: 1, workflow_runs: [row] }, { status: 503 }),
    ]
  ) {
    const read = githubWorkflowRuns(
      () => Promise.resolve(res),
      [binding],
      () => Promise.resolve({ complete: true, executions: [current] }),
    );
    check(!(await read(binding, stop.signal)).complete);
  }
});
Deno.test("Actions の保留と失敗を成功と区別し、未承認の取得先や中断後は読み取らない", async () => {
  const stop = new AbortController();
  for (
    const [status, conclusion, expected] of [["in_progress", null, "pending"], [
      "completed",
      "failure",
      "failed",
    ], ["completed", "timed_out", "failed"]] as const
  ) {
    let calls = 0;
    const read = githubWorkflowRuns(
      () => {
        calls++;
        return Promise.resolve(
          Response.json({
            total_count: 1,
            workflow_runs: [{ ...row, status, conclusion }],
          }),
        );
      },
      [binding],
      () =>
        Promise.resolve({
          complete: true,
          executions: [{ ...current, status: expected }],
        }),
    );
    check(!(await read({ ...binding, revision: "2" }, stop.signal)).complete);
    check(!(await read(binding, AbortSignal.abort())).complete);
    const history = await read(binding, stop.signal);
    check(
      history.complete && history.executions[0].status === expected &&
        calls === 1,
    );
  }
});
