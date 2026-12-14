import {
  githubWorkflowRuns,
  type WorkflowBinding,
} from "./github_workflow_runs.ts";
import { Queue, REPO } from "./queue.ts";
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

Deno.test("片側だけの再試行を再起動後も保持し、双方の古い成功が一致しても再採用しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (const side of ["github", "approved"]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      const signal = new AbortController().signal;
      let remote = 2, local = 2;
      const read = () =>
        githubWorkflowRuns(
          q,
          () =>
            Promise.resolve(
              Response.json({
                total_count: 1,
                workflow_runs: [{ ...row, run_attempt: remote }],
              }),
            ),
          [binding],
          () =>
            Promise.resolve({
              complete: true,
              executions: [{ ...current, attempt: local }],
            }),
        )(binding, signal);
      check((await read()).complete);
      if (side === "github") remote++;
      else local++;
      check(!(await read()).complete);
      q.close();
      q = new Queue(path);
      local = remote = 2;
      check(!(await read()).complete);
      local = remote = 3;
      check((await read()).complete);
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("別接続が先に追加実行を確認した後、遅れて届いた旧一覧で成功に戻さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" }),
    q = new Queue(path),
    peer = new Queue(path);
  try {
    const signal = new AbortController().signal;
    const rows = [row, { ...row, id: 21, run_attempt: 1 }];
    const approved = [current, { ...current, runId: 21, attempt: 1 }];
    const read = (count: number) =>
      githubWorkflowRuns(
        peer,
        () =>
          Promise.resolve(
            Response.json({
              total_count: count,
              workflow_runs: rows.slice(0, count),
            }),
          ),
        [binding],
        () =>
          Promise.resolve({
            complete: true,
            executions: approved.slice(0, count),
          }),
      )(binding, signal);
    let newer = false;
    const older = githubWorkflowRuns(
      q,
      async () => {
        newer = (await read(2)).complete;
        return Response.json({ total_count: 1, workflow_runs: [row] });
      },
      [binding],
      () => Promise.resolve({ complete: true, executions: [current] }),
    );
    check(!(await older(binding, signal)).complete);
    check(newer);
    check(!(await read(1)).complete);
    check((await read(2)).complete);
  } finally {
    q.close();
    peer.close();
    Deno.removeSync(path);
  }
});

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
    const q = new Queue();
    try {
      const read = githubWorkflowRuns(
        q,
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
    } finally {
      q.close();
    }
  }
  for (
    const res of [
      Response.json({ total_count: 2, workflow_runs: [row] }),
      Response.json({ total_count: 1, workflow_runs: [] }),
      Response.json({ total_count: 1, workflow_runs: [row] }, {
        headers: { Link: '<https://example.invalid/>; rel="next"' },
      }),
      Response.json({ total_count: 1, workflow_runs: [row] }, {
        status: 503,
      }),
    ]
  ) {
    const q = new Queue();
    try {
      const read = githubWorkflowRuns(
        q,
        () => Promise.resolve(res),
        [binding],
        () => Promise.resolve({ complete: true, executions: [current] }),
      );
      check(!(await read(binding, stop.signal)).complete);
    } finally {
      q.close();
    }
  }
});
Deno.test("Actions の保留と失敗を成功と区別し、未承認の取得先や中断後は読み取らない", async () => {
  const q = new Queue();
  try {
    const stop = new AbortController();
    for (
      const [status, conclusion, expected] of [
        ["in_progress", null, "pending"],
        [
          "completed",
          "failure",
          "failed",
        ],
        ["completed", "timed_out", "failed"],
      ] as const
    ) {
      let calls = 0;
      const read = githubWorkflowRuns(
        q,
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
  } finally {
    q.close();
  }
});
