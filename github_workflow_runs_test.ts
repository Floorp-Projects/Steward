import { DatabaseSync } from "node:sqlite";
import { githubWorkflowRuns } from "./github_workflow_runs.ts";
import { Queue, REPO } from "./queue.ts";

import {
  binding,
  current,
  interruptedRegistry,
  row,
  sha,
} from "./testing/workflow_fixture.ts";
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
Deno.test("QA 複数ページの再照合中に増えた試行を記録し、再起動後に古い一覧だけで通さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const signal = new AbortController().signal;
  const base = "/actions/workflows/11/runs?head_sha=" + sha +
    "&event=pull_request&per_page=100";
  const url = "https://api.github.com/repos/" + REPO + base;
  const links = "https://api.github.com/repositories/7" + base;
  let local = 2, remote = 2, calls = 0, change = false;
  const read = () =>
    githubWorkflowRuns(
      q,
      (req) => {
        calls++;
        const second = calls % 2 === 0;
        check(req.url === url + (second ? "&page=2" : ""));
        if (change && calls === 4) remote++;
        const rows = second
          ? [{ ...row, id: 101, run_attempt: remote }]
          : Array.from({ length: 100 }, (_, i) => ({ ...row, id: i + 1 }));
        const link = second
          ? "<" + links + '&page=1>; rel="prev", <' + links +
            '&page=1>; rel="first"'
          : "<" + links + '&page=2>; rel="next", <' + links +
            '&page=2>; rel="last"';
        return Promise.resolve(
          Response.json({ total_count: 101, workflow_runs: rows }, {
            headers: { link },
          }),
        );
      },
      [binding],
      () =>
        Promise.resolve({
          complete: true,
          executions: Array.from(
            { length: 101 },
            (_, i) => ({
              ...current,
              runId: i + 1,
              attempt: i === 100 ? local : 2,
            }),
          ),
        }),
      { maxPages: 2 },
    )(binding, signal);
  try {
    check((await read()).complete && calls === 4);
    calls = 0;
    change = true;
    check(!(await read()).complete && calls === 4);
    q.close();
    q = new Queue(path);
    calls = 0;
    change = false;
    remote = 2;
    check(!(await read()).complete);
    local = remote = 3;
    check((await read()).complete);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("QA 途中の通信断後も既知の総数を下回る一覧を拒否し、全件一致で復旧する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const signal = new AbortController().signal;
  const url = "https://api.github.com/repos/" + REPO +
    "/actions/workflows/11/runs?head_sha=" + sha +
    "&event=pull_request&per_page=100";
  let phase = "lost", calls = 0;
  const read = () =>
    githubWorkflowRuns(
      q,
      (req) => {
        calls++;
        const second = req.url === url + "&page=2";
        if (second && phase === "lost") {
          return Promise.resolve(
            new Response(null, { status: 503 }),
          );
        }
        const count = phase === "stale" ? 100 : 101;
        const link = second
          ? "<" + url + '&page=1>; rel="prev"'
          : "<" + url + '&page=2>; rel="next"';
        return Promise.resolve(
          Response.json({
            total_count: count,
            workflow_runs: Array.from(
              { length: second ? 1 : 100 },
              (_, i) => ({ ...row, id: second ? 101 : i + 1 }),
            ),
          }, { headers: count === 100 ? {} : { link } }),
        );
      },
      [binding],
      () =>
        Promise.resolve({
          complete: true,
          executions: Array.from(
            { length: phase === "recovered" ? 101 : 100 },
            (_, i) => ({ ...current, runId: i + 1 }),
          ),
        }),
      { maxPages: 2 },
    )(binding, signal);
  try {
    check(!(await read()).complete && calls === 2);
    q.close();
    q = new Queue(path);
    phase = "stale";
    check(!(await read()).complete);
    phase = "recovered";
    check((await read()).complete);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

for (
  const conflict of [{ workflowId: 12 }, { pr: 6 }, { sha: "b".repeat(40) }]
) {
  Deno.test(
    "同一リポジトリの実行番号を別の対象として再利用せず、再起動後は新規実行で復帰 " +
      Object.keys(conflict)[0],
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      try {
        const snapshot = new Map([[20, 2]]);
        check(q.observeWorkflowAttempts(binding, snapshot));
        check(
          q.observeWorkflowAttempts({
            ...binding,
            ...conflict,
            repositoryId: 100,
          }, snapshot),
        );
        check(
          !q.observeWorkflowAttempts({ ...binding, ...conflict }, snapshot),
        );
        q.close();
        q = new Queue(path);
        check(!q.observeWorkflowAttempts(binding, snapshot));
        check(
          !q.observeWorkflowAttempts(
            { ...binding, ...conflict },
            new Map([[20, 3]]),
          ),
        );
        check(q.observeWorkflowAttempts(binding, new Map([[20, 2], [21, 1]])));
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("状態が文字列でない実行履歴を保留として採用しない", async () => {
  const q = new Queue();
  try {
    const read = githubWorkflowRuns(
      q,
      () =>
        Promise.resolve(
          Response.json({
            total_count: 1,
            workflow_runs: [{ ...row, status: ["queued"], conclusion: null }],
          }),
        ),
      [binding],
      () =>
        Promise.resolve({
          complete: true,
          executions: [{ ...current, status: "pending" }],
        }),
    );
    check(!(await read(binding, new AbortController().signal)).complete);
  } finally {
    q.close();
  }
});

Deno.test("承認元の停止・不完全な応答でも観測した新試行を記録し、再起動後に旧合格へ戻さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (const kind of ["offline", "partial", "github-offline", "mixed"]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      const read = (phase: "initial" | "outage" | "stale" | "recovered") => {
        const outage = phase === "outage";
        const fresh = phase === "recovered";
        const run = {
          ...row,
          run_attempt: fresh || (outage && kind !== "github-offline") ? 3 : 2,
        };
        const rows = outage && kind === "mixed"
          ? [{ ...row, id: 19, workflow_id: 42 }, run]
          : [run];
        return githubWorkflowRuns(
          q,
          () => {
            if (outage && kind === "github-offline") {
              return Promise.reject(Error("offline"));
            }
            return Promise.resolve(
              Response.json({ total_count: rows.length, workflow_runs: rows }),
            );
          },
          [binding],
          () => {
            if (outage && kind === "offline") throw Error("no decision");
            return Promise.resolve({
              complete:
                !(outage && ["partial", "github-offline"].includes(kind)),
              executions: [{
                ...current,
                attempt: fresh || (outage && kind === "github-offline") ? 3 : 2,
              }],
            });
          },
        )(binding, new AbortController().signal);
      };
      check((await read("initial")).complete);
      check(!(await read("outage")).complete);
      q.close();
      q = new Queue(path);
      if ((await read("stale")).complete) {
        throw Error("Stale success after " + kind);
      }
      check((await read("recovered")).complete);
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  }
});

for (
  const fault of [
    "short",
    "missing-count",
    "bad-link",
    "duplicate-first",
    "duplicate-last",
    "invalid-row",
    "foreign",
  ]
) {
  Deno.test(
    "QA 不完全なページでも対象を特定できた新試行は再起動後の旧成功を止める " +
      fault,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      try {
        const newer = { ...row, run_attempt: 3 };
        const read = (attempt: number, broken = false) => {
          const rows: unknown[] = [{ ...row, run_attempt: attempt }];
          const headers = new Headers();
          let count: number | undefined = 1;
          if (broken) {
            if (fault === "short") count = 2;
            if (fault === "missing-count") count = undefined;
            if (fault === "bad-link") {
              headers.set("Link", '<https://example.invalid/>; rel="next"');
            }
            if (fault === "duplicate-first") {
              rows.push(row);
              count = 2;
            }
            if (fault === "duplicate-last") {
              rows.unshift(row);
              count = 2;
            }
            if (fault === "invalid-row") {
              rows.unshift(null);
              count = 2;
            }
            if (fault === "foreign") {
              rows[0] = { ...newer, workflow_id: 99 };
              count = 2;
            }
          }
          return githubWorkflowRuns(
            q,
            () =>
              Promise.resolve(
                Response.json({ total_count: count, workflow_runs: rows }, {
                  headers,
                }),
              ),
            [binding],
            () =>
              Promise.resolve({
                complete: true,
                executions: [{ ...current, attempt: broken ? 2 : attempt }],
              }),
          )(binding, new AbortController().signal);
        };
        check((await read(2)).complete);
        check(!(await read(3, true)).complete);
        q.close();
        q = new Queue(path);
        check((await read(2)).complete === (fault === "foreign"));
        check((await read(3)).complete);
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

for (const side of ["actions", "approved", "cancelled", "pending"]) {
  Deno.test(
    "QA 同一試行の確定した不合格を古い合格で上書きしない " + side,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      try {
        const read = (phase: "pass" | "split" | "failed" | "retry") => {
          const attempt = phase === "retry" ? 3 : 2;
          const split = phase === "split";
          const run = { ...row, run_attempt: attempt };
          if (phase === "failed" || split && side === "actions") {
            run.conclusion = "failure";
          }
          if (split && side === "cancelled") run.conclusion = "cancelled";
          return githubWorkflowRuns(
            q,
            () =>
              Promise.resolve(
                Response.json({
                  total_count: 1,
                  workflow_runs: [
                    split && side === "pending"
                      ? { ...run, status: "in_progress", conclusion: null }
                      : run,
                  ],
                }),
              ),
            [binding],
            () =>
              Promise.resolve({
                complete: true,
                executions: [{
                  ...current,
                  attempt,
                  status: phase === "failed" || split && side === "approved"
                    ? "failed"
                    : "passed",
                }],
              }),
          )(binding, new AbortController().signal);
        };
        check((await read("pass")).complete);
        check(!(await read("split")).complete);
        q.close();
        q = new Queue(path);
        check((await read("pass")).complete === (side === "pending"));
        check((await read("failed")).complete);
        check(!(await read("pass")).complete);
        check((await read("retry")).complete);
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("承認台帳の次ページ取得前に失敗試行を確定し別接続の旧合格を失効させる", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new Queue(path);
  try {
    const old = new Map([[20, 2]]);
    check(peer.observeWorkflowAttempts(binding, old));
    let stale: boolean | undefined, conflicting: boolean | undefined;
    const source = interruptedRegistry(() => {
      stale = peer.observeWorkflowAttempts(binding, old);
      conflicting = peer.observeWorkflowAttempts(binding, new Map([[20, 3]]));
      throw Error("interrupted");
    });
    const result = await githubWorkflowRuns(
      q,
      () => Promise.reject(Error("offline")),
      [binding],
      source,
    )(binding, new AbortController().signal);
    check(!result.complete && stale === false && conflicting === false);
    check(peer.observeWorkflowAttempts(binding, new Map([[20, 4]])));
  } finally {
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});
for (const side of ["registry", "actions"]) {
  Deno.test(
    "上限超過でも識別できた試行を失わず旧合格への復帰を拒否 " + side,
    async () => {
      const db = new DatabaseSync(":memory:");
      const q = new Queue(db);
      try {
        const old = new Map([[20, 2]]);
        check(q.observeWorkflowAttempts(binding, old));
        const read = githubWorkflowRuns(
          q,
          () => {
            if (side === "registry") return Promise.reject(Error("offline"));
            const rows = [...Array(100).fill(null), {
              ...row,
              run_attempt: 3,
              conclusion: "failure",
            }];
            return Promise.resolve(
              Response.json({ total_count: 101, workflow_runs: rows }),
            );
          },
          [binding],
          () =>
            Promise.resolve({
              complete: true,
              executions: side === "registry"
                ? [
                  ...Array.from(
                    { length: 1000 },
                    (_, i) => ({ ...current, runId: i + 100 }),
                  ),
                  {
                    ...current,
                    runId: 1100,
                    attempt: 3,
                    status: "failed" as const,
                  },
                ]
                : [current],
            }),
        );
        check(!(await read(binding, new AbortController().signal)).complete);
        const id = side === "registry" ? 1100 : 20;
        check(
          db.prepare("SELECT attempt FROM workflow_nonpassing WHERE run=?").get(
            id,
          )?.attempt === 3,
        );
        check(
          db.prepare("SELECT total FROM workflow_run_counts").get()?.total ===
            (side === "registry" ? 1001 : 1),
        );
        check(!q.observeWorkflowAttempts(binding, old));
        check(!q.observeWorkflowAttempts(binding, new Map([[20, 3]])));
        if (side === "actions") {
          check(q.observeWorkflowAttempts(binding, new Map([[20, 4]])));
        }
      } finally {
        q.close();
      }
    },
  );
}
