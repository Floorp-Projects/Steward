import { DatabaseSync } from "node:sqlite";
import { monitorVerified } from "./loop.ts";
import { Supervisor } from "./supervisor.ts";
import { opened } from "./demo.ts";
import { IssueReadError, readPublicGitHub } from "./github_reader.ts";
import { importBacklogPage, startVerified } from "./github_scheduling.ts";
import { Queue, REPO } from "./queue.ts";
import { reviewIntake } from "./review_intake.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const root = "https://api.github.com/repos/" + REPO;
const signal = new AbortController().signal;
const now = "2026-12-10T08:00:00Z";
const later = "2026-12-10T08:01:00Z";
const earlier = "2026-12-10T07:59:00Z";
const quotaAvailable = () => true;
function item(number: number) {
  return {
    number,
    repository_url: root,
    state: "open",
    assignee: null,
    assignees: [],
    updated_at: now,
    title: "fixture-only",
    user: { id: 123, type: "User" },
    body: "discard-this-fixture",
  };
}
function reply(data: unknown): typeof fetch {
  return () => Promise.resolve(Response.json(data));
}
function enqueue(q: Queue, issue: number) {
  const state = {
    issue,
    assigned: false,
    state: "open",
    updatedAt: now,
    author: "User",
  } as const;
  eq(
    q.github.observe({
      ...state,
      action: "opened",
      delivery: "opened-" + issue,
    }),
    true,
  );
  eq(q.github.confirm(issue, 1, "normal", state), "queued");
}

Deno.test("公開 GET は指定リポジトリと正の番号に限定し、PR 読取も同じ制限を使う", async () => {
  let calls = 0;
  const request: typeof fetch = (url, init) => {
    calls++;
    eq(url, root + "/pulls/7");
    eq(init?.credentials, "omit");
    eq(init?.redirect, "error");
    eq(init?.method, "GET");
    return Promise.resolve(Response.json(7));
  };
  for (
    const path of [
      "pulls/-1",
      "pulls/1.2",
      "issues/0",
      "pulls/9007199254740992",
    ] as const
  ) {
    const error = await readPublicGitHub(path, signal, request).catch((e) => e);
    eq(error instanceof IssueReadError && error.code, "invalid_issue");
  }
  eq(await readPublicGitHub("pulls/7", signal, request), 7);
  eq(calls, 1);
});

Deno.test("未解決の全ページで PR・既知案件を除外し、再起動後の重複受信でも分類待ちを維持", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    enqueue(q, 40);
    q.receive(opened(41), false, undefined, "security");
    const before = q.outbox.pending().length;
    const pending = {
      issue: 3,
      updatedAt: later,
      state: "open",
      assigned: true,
      action: "assigned",
      delivery: "early",
    } as const;
    eq(q.github.observe(pending), true);
    const first = [
      item(1),
      item(1),
      { ...item(2), assignees: [{ id: 4 }] },
      item(3),
      item(40),
      item(41),
      { ...item(42), state: "closed" },
      ...Array.from(
        { length: 13 },
        (_, i) => ({ ...item(i + 10), pull_request: {} }),
      ),
    ];
    const request: typeof fetch = (url, init) => {
      eq(init?.method, "GET");
      eq(init?.credentials, "omit");
      eq(init?.redirect, "error");
      eq(
        url,
        root +
          "/issues?state=open&sort=created&direction=asc&per_page=20&page=1",
      );
      return Promise.resolve(
        Response.json(first, { headers: { Link: "ignored" } }),
      );
    };
    const page = await importBacklogPage(q, 1, { signal, request });
    eq(page.added, 3);
    eq(page.nextPage, 2);
    eq(q.github.get(3)?.updatedAt, later);
    eq(q.github.get(3)?.action, "assigned");
    eq(q.get(1), undefined);
    eq(q.get(41)?.hold, "security");
    eq(q.outbox.pending().length, before);
    q.close();
    q = new Queue(path);
    eq((await importBacklogPage(q, 1, { signal, request })).added, 0);
    const last = await importBacklogPage(q, 2, {
      signal,
      request: (url) => {
        eq(String(url).endsWith("&page=2"), true);
        return Promise.resolve(Response.json([item(1), item(4)]));
      },
    });
    eq(last.added, 1);
    eq(last.nextPage, null);
    eq(q.github.get(1)?.revision, 1);
    eq(q.github.get(1)?.action, "backlog");
    eq(q.awaitingClassification().length, 4);
    eq(q.classify(1, "normal"), false);
    const list = await reviewIntake(q, ["list"], request);
    eq(list.ok && "pending" in list && list.pending?.length, 4);
    eq(JSON.stringify(list).includes("discard-this-fixture"), false);
    eq(q.outbox.pending().length, before);
    const inspect = await reviewIntake(q, ["inspect", "1"], reply(item(1)));
    if (!inspect.ok || !("ref" in inspect)) throw Error("Expected inspection");
    eq(
      (await reviewIntake(q, ["accept", inspect.ref], reply(item(1)))).ok,
      true,
    );
    eq(q.get(1)?.backlog, 1);
    eq(q.claimCandidate()?.issue, 40);
    const count = q.outbox.pending().length;
    eq((await importBacklogPage(q, 1, { signal, request })).added, 0);
    eq(q.outbox.pending().length, count);
    eq(JSON.stringify(q.history()).includes("discard-this-fixture"), false);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("担当通知を失っても一覧で稼働中と待機中の案件を保留し、再起動後に停止を優先する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const host = new MockGVisor();
  try {
    for (const id of [1, 2, 3]) enqueue(q, id);
    const job = new Worker(q, host).start()!;
    eq(job.issue, 1);
    q.prepareStop(job, "saved-work", { stage: "qa", sha: "a".repeat(40) });
    const assigned = (n: number, time: string) => ({
      ...item(n),
      updated_at: time,
      assignees: [{ id: 19 }],
    });
    const request = reply([
      assigned(1, later),
      assigned(2, now),
      assigned(3, earlier),
      assigned(1, later),
      item(4),
    ]);
    const peer = new Queue(path);
    try {
      const result = await importBacklogPage(peer, 1, { signal, request });
      eq(result.added, 1);
      eq(result.held, 2);
    } finally {
      peer.close();
    }
    eq(q.stopPlan(job)?.next.stage, "blocked");
    eq(q.stopPlan(job)?.ref, "saved-work");
    eq(q.github.get(1)?.revision, 2);
    eq(q.github.get(2)?.revision, 2);
    eq(q.get(2)?.hold, "github-check");
    eq(q.github.approvedVersion(3), now);
    eq(
      q.github.confirm(1, 2, "normal", {
        issue: 1,
        state: "open",
        assigned: true,
        updatedAt: later,
        author: "User",
      }),
      "stopping",
    );
    q.close();
    q = new Queue(path);
    const worker = new Worker(q, host);
    host.confirm = false;
    eq(worker.recover(), false);
    eq(q.claim(), null);
    eq((await importBacklogPage(q, 1, { signal, request })).added, 0);
    eq(q.github.get(1)?.revision, 2);
    host.confirm = true;
    eq(worker.recover(), true);
    eq(q.get(1)?.hold, "github-check");
    eq(q.outbox.pending().some((op) => op.event === "qa"), false);
    eq(q.claimCandidate()?.issue, 3);
    eq(
      q.github.confirm(1, 2, "normal", {
        issue: 1,
        state: "open",
        assigned: true,
        updatedAt: later,
        author: "User",
      }),
      "assigned",
    );
    eq(q.get(1)?.hold, "assigned");
    await importBacklogPage(q, 1, {
      signal,
      request: reply([item(1), item(2)]),
    });
    eq(q.get(1)?.hold, "assigned");
    eq(q.github.get(2)?.revision, 2);
    eq(q.claimCandidate()?.issue, 3);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("着手前の読取中に一覧が人間の担当を検出したら旧回答では作業を始めない", async () => {
  const q = new Queue(), host = new MockGVisor();
  try {
    enqueue(q, 1);
    enqueue(q, 2);
    const result = await startVerified(q, new Worker(q, host), {
      signal,
      quotaAvailable,
      request: async () => {
        const page = await importBacklogPage(q, 1, {
          signal,
          request: reply([{ ...item(1), assignees: [{ id: 7 }] }]),
        });
        eq(page.held, 1);
        return Response.json(item(1));
      },
    });
    eq(result.state, "stale");
    eq(q.get(1)?.attempt, 0);
    eq(q.github.restricted(1), true);
    eq(host.active, undefined);
    eq(q.claimCandidate()?.issue, 2);
  } finally {
    q.close();
  }
});

Deno.test("一覧保存の途中で失敗しても停止予定と受付版を一緒に戻し、同じページで復旧する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new DatabaseSync(path);
  try {
    enqueue(q, 1);
    const job = new Worker(q, new MockGVisor()).start()!;
    const request = reply([{ ...item(1), assignees: [{ id: 19 }] }, item(2)]);
    peer.exec(
      "CREATE TRIGGER interrupt_page BEFORE INSERT ON inbox WHEN NEW.issue=2 BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    const failure = await importBacklogPage(q, 1, { signal, request }).catch(
      (e) => e,
    );
    eq(failure instanceof Error, true);
    eq(q.github.approvedVersion(1), now);
    eq(q.get(1)?.hold, null);
    eq(!!q.stopPlan(job), false);
    eq(q.github.get(2), undefined);
    peer.exec("DROP TRIGGER interrupt_page");
    const page = await importBacklogPage(q, 1, { signal, request });
    eq(page.added, 1);
    eq(page.held, 1);
    eq(q.stopPlan(job)?.next.stage, "blocked");
    eq(q.github.get(1)?.revision, 2);
    eq(q.github.get(2)?.revision, 1);
  } finally {
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("一覧の異常・中止・件数超過・対象外はページの一部も登録しない", async () => {
  const q = new Queue();
  try {
    const stopped = new AbortController();
    stopped.abort();
    for (
      const options of [
        {
          signal,
          request: reply([item(1), {
            ...item(2),
            repository_url: root + "-other",
          }]),
        },
        {
          signal,
          request: reply([item(1), { ...item(2), updated_at: "bad" }]),
        },
        { signal, request: reply(Array(21).fill(item(1))) },
        { signal: stopped.signal, request: reply([item(1)]) },
        { signal, request: reply({}) },
      ]
    ) {
      const error = await importBacklogPage(q, 1, options).catch((e) => e);
      eq(error instanceof IssueReadError, true);
      eq(q.github.list().length, 0);
    }
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
  }
});

for (
  const [change, patch] of Object.entries({
    edited: { updated_at: later },
    assigned: { assignees: [{ id: 42 }] },
    closed: { state: "closed" },
    legacy: {},
  })
) {
  Deno.test(
    "着手直前の再照合で変更または基準なしを保留し、他案件へ切り替えない " +
      change,
    async () => {
      const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
      try {
        if (change === "legacy") q.receive(opened(1));
        else enqueue(q, 1);
        enqueue(q, 2);
        const request = reply({ ...item(1), ...patch });
        const result = await startVerified(q, w, {
          signal,
          request,
          quotaAvailable,
        });
        eq(result.state, "held");
        eq(q.get(1)?.hold, "github-check");
        eq(q.get(1)?.attempt, 0);
        eq(q.get(2)?.attempt, 0);
        eq(host.active, undefined);
        eq(q.github.get(1)?.action, "preflight");
        const list = await reviewIntake(q, ["list"], request);
        eq(list.ok && "pending" in list && list.pending?.length, 1);
        const inspect = await reviewIntake(q, ["inspect", "1"], request);
        if (!inspect.ok || !("ref" in inspect)) {
          throw Error("Expected inspection");
        }
        eq((await reviewIntake(q, ["accept", inspect.ref], request)).ok, true);
        if (change === "assigned") eq(q.get(1)?.hold, "assigned");
        else if (change === "closed") eq(q.get(1)?.stage, "closed");
        else {
          const verified = await startVerified(q, w, {
            signal,
            request,
            quotaAvailable,
          });
          eq(verified.state === "started" && verified.job.issue, 1);
          eq(host.active?.id, "1/1");
        }
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("着手前の照合不能、対象違い、古い応答、契約枯渇・中断では着手せず再確認できる", async () => {
  const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
  try {
    enqueue(q, 1);
    enqueue(q, 2);
    const args = { signal, request: reply(item(1)), quotaAvailable };
    for (
      const request of [
        reply(item(2)),
        reply({ ...item(1), pull_request: {} }),
        () => Promise.resolve(new Response(null, { status: 503 })),
        () => Promise.reject(Error("offline")),
      ]
    ) {
      eq(
        (await startVerified(q, w, { ...args, request })).state,
        "unconfirmed",
      );
    }
    eq(
      (await startVerified(q, w, {
        ...args,
        request: reply({ ...item(1), updated_at: earlier }),
      })).state,
      "stale",
    );
    let quota = 1;
    eq(
      (await startVerified(q, w, {
        ...args,
        quotaAvailable: () => quota-- > 0,
      })).state,
      "quota",
    );
    eq(
      (await startVerified(q, w, {
        ...args,
        quotaAvailable: () => {
          throw Error("unavailable");
        },
      })).state,
      "quota",
    );
    const cancel = new AbortController();
    const attempt = startVerified(q, w, { ...args, signal: cancel.signal });
    cancel.abort();
    eq((await attempt).state, "aborted");
    eq(host.active, undefined);
    eq(q.get(1)?.attempt, 0);
    eq(q.get(2)?.attempt, 0);
    eq((await startVerified(q, w, args)).state, "started");
    eq(host.active?.id, "1/1");
  } finally {
    q.close();
  }
});

for (const change of ["priority", "revision", "mode", "notice", "claimed"]) {
  Deno.test(
    "別接続で照合中に変更された場合は古い確認で着手しない " + change,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const q = new Queue(path), other = new Queue(path);
      const host = new MockGVisor(), w = new Worker(q, host);
      try {
        enqueue(q, 1);
        enqueue(q, 2);
        const response = Promise.withResolvers<Response>();
        const pending = startVerified(q, w, {
          signal,
          quotaAvailable,
          request: () => response.promise,
        });
        if (change === "priority") {
          eq(other.rank(2, 0, "urgent", "human"), true);
        }
        if (change === "revision") {
          eq(other.rank(1, 0, "urgent", "human"), true);
        }
        if (change === "mode") {
          other.setMode("paused");
          other.setMode("running");
        }
        if (change === "notice") {
          eq(
            other.github.observe({
              issue: 1,
              action: "edited",
              updatedAt: later,
              state: "open",
              assigned: false,
              delivery: "edited",
            }),
            true,
          );
        }
        if (change === "claimed") {
          eq(other.claim()?.issue, 1);
        }
        response.resolve(Response.json(item(1)));
        eq((await pending).state, "stale");
        eq(q.get(1)?.attempt, change === "claimed" ? 1 : 0);
        eq(q.get(2)?.attempt, 0);
        eq(host.active, undefined);
      } finally {
        q.close();
        other.close();
        Deno.removeSync(path);
      }
    },
  );
}

// Move only the synthetic database deadline rather than sleeping or changing
// the system clock. Return the persisted HTTP status to check restart safety.
function expire(path: string, issue: number) {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(
      "UPDATE github_rechecks SET retry_at=0 WHERE issue=? RETURNING status",
    ).get(issue)?.status;
  } finally {
    db.close();
  }
}

for (const status of [404, 410]) {
  Deno.test(
    "個別の取得不能は再起動後も照合待ち。別案件は独自の確認後だけ着手 " +
      status,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      const host = new MockGVisor();
      try {
        enqueue(q, 1);
        enqueue(q, 2);
        const options = { signal, quotaAvailable };
        let calls = 0;
        const retry = await startVerified(q, new Worker(q, host), {
          ...options,
          request: () => {
            calls++;
            return Promise.resolve(new Response(null, { status }));
          },
        });
        eq(calls, 1);
        eq(retry.state, "unconfirmed");
        eq("status" in retry && retry.status, status);
        eq("retryAt" in retry && Number(retry.retryAt) > Date.now(), true);
        eq(q.get(1)?.attempt, 0);
        eq(q.get(1)?.failures, 0);
        eq(q.get(1)?.stage, "queued");
        eq(q.get(2)?.attempt, 0);
        q.close();
        q = new Queue(path);
        const w = new Worker(q, host);
        eq(q.rank(1, 0, "priority", "human"), true);
        eq(q.claimCandidate()?.issue, 2);
        const jobs = q.dashboardJobs();
        eq(jobs[0].issue, 2);
        eq(jobs[0].retryAt, null);
        eq(jobs[1].retryAt, "retryAt" in retry ? retry.retryAt : undefined);
        eq(
          (await startVerified(q, w, { ...options, request: reply(item(1)) }))
            .state,
          "unconfirmed",
        );
        eq(host.active, undefined);
        const started = await startVerified(q, w, {
          ...options,
          request: (url) => {
            eq(url, root + "/issues/2");
            return Promise.resolve(Response.json(item(2)));
          },
        });
        if (started.state !== "started") throw Error("Expected fresh issue");
        eq(started.job.issue, 2);
        eq(
          w.stop(started.job, "saved", {
            stage: "reporter",
            reason: "version",
          }),
          true,
        );
        eq(q.claimCandidate(), null);
        eq(expire(path, 1), status);
        eq(q.dashboardJobs().find((j) => j.issue === 1)?.retryAt, null);
        eq(w.start(), null);
        const changed = await startVerified(q, w, {
          ...options,
          request: reply({ ...item(1), assignees: [{}] }),
        });
        eq(changed.state, "held");
        eq(q.get(1)?.hold, "github-check");
        eq(q.get(1)?.attempt, 0);
        eq(host.active, undefined);
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("観測間隔が再照合期限より長くても未確認の後続案件に順番が回り、着手後は本来の順位に戻る", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), host = new MockGVisor(), w = new Worker(q, host);
  const urls: string[] = [];
  try {
    for (const issue of [1, 2, 3, 4]) enqueue(q, issue);
    for (const issue of [1, 2]) {
      const result = await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: (url) => {
          urls.push(String(url));
          return Promise.resolve(new Response(null, { status: 404 }));
        },
      });
      eq(result.state, "unconfirmed");
      eq(expire(path, issue), 404);
    }
    eq(urls.join(), [root + "/issues/1", root + "/issues/2"].join());
    const third = await startVerified(q, w, {
      signal,
      quotaAvailable,
      request: reply(item(3)),
    });
    if (third.state !== "started") throw Error("Expected next candidate");
    eq(third.job.issue, 3);
    eq(
      w.stop(third.job, "saved", { stage: "blocked", reason: "manual" }),
      true,
    );
    eq(q.claimCandidate()?.issue, 1);
    eq(q.claim(), null);
    eq(
      (await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: reply(item(1)),
      })).state,
      "started",
    );
    eq(host.active?.id, "1/1");
    eq(q.get(2)?.attempt, 0);
    eq(q.get(4)?.attempt, 0);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("別接続が404を記録したら期限後にも古い成功応答では着手しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), other = new Queue(path), host = new MockGVisor();
  const w = new Worker(q, host);
  try {
    enqueue(q, 1);
    const delayed = Promise.withResolvers<Response>();
    const first = startVerified(q, w, {
      signal,
      quotaAvailable,
      request: () => delayed.promise,
    });
    const missing = () => Promise.resolve(new Response(null, { status: 404 }));
    for (let i = 1; i <= 2; i++) {
      const result = await startVerified(other, new Worker(other, host), {
        signal,
        quotaAvailable,
        request: missing,
      });
      eq(result.state, "unconfirmed");
      eq(expire(path, 1), 404);
      eq(q.claimCandidate()?.recheck, i);
    }
    delayed.resolve(Response.json(item(1)));
    eq((await first).state, "stale");
    eq(q.get(1)?.attempt, 0);
    eq(host.active, undefined);
    eq(
      (await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: reply(item(1)),
      })).state,
      "started",
    );
    eq(host.active?.id, "1/1");
  } finally {
    other.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("取得不能後は新しい通知の分類と最新情報の照合で期限前にも復帰できる", async () => {
  const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
  try {
    enqueue(q, 1);
    await startVerified(q, w, {
      signal,
      quotaAvailable,
      request: () => Promise.resolve(new Response(null, { status: 404 })),
    });
    eq(q.claimCandidate(), null);
    const fresh = {
      issue: 1,
      assigned: false,
      state: "open",
      updatedAt: later,
      author: "User",
    } as const;
    eq(
      q.github.observe({ ...fresh, action: "edited", delivery: "changed" }),
      true,
    );
    eq(q.claimCandidate(), null);
    eq(q.github.confirm(1, 2, "normal", fresh), "queued");
    eq(q.claimCandidate()?.issue, 1);
    eq(
      (await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: reply(item(1)),
      })).state,
      "stale",
    );
    eq(host.active, undefined);
    eq(
      (await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: reply({ ...item(1), updated_at: later }),
      })).state,
      "started",
    );
  } finally {
    q.close();
  }
});

Deno.test("全体の通信障害・サービス制限・認可エラーでは後続案件を順に照会しない", async () => {
  const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
  try {
    for (const issue of [1, 2, 3]) enqueue(q, issue);
    const urls: string[] = [];
    for (const status of [401, 403, 429, 500, 503, 0]) {
      const result = await startVerified(q, w, {
        signal,
        quotaAvailable,
        request: (url) => {
          urls.push(String(url));
          return status
            ? Promise.resolve(new Response(null, { status }))
            : Promise.reject(Error("offline"));
        },
      });
      eq(result.state, "unconfirmed");
      eq(q.claimCandidate()?.issue, 1);
    }
    eq(urls.length, 6);
    eq(urls.every((url) => url === root + "/issues/1"), true);
    eq(host.active, undefined);
  } finally {
    q.close();
  }
});

Deno.test("運転ループは再照合を必須にし、通信失敗時も同期の無条件着手に戻らない", async () => {
  const q = new Queue(),
    host = new MockGVisor(),
    supervisor = new Supervisor(q, host);
  const stop = new AbortController(), states: string[] = [];
  let lookups = 0;
  try {
    enqueue(q, 1);
    await monitorVerified(supervisor, {
      intervalMs: 10,
      observationMs: 500,
      signal: stop.signal,
      quotaAvailable,
      observe: () => Promise.resolve({ quotaAvailable: true }),
      request: () =>
        ++lookups === 1
          ? Promise.reject(Error("unavailable"))
          : Promise.resolve(Response.json(item(1))),
      record: (s) => states.push(s),
    }, () => {
      if (lookups === 1) {
        eq(q.get(1)?.attempt, 0);
        eq(host.active, undefined);
      }
      if (states.length >= 2) stop.abort();
      return Promise.resolve();
    });
    eq(lookups, 2);
    eq(states.join(), "unconfirmed,started");
    eq(host.active?.id, "1/1");
  } finally {
    q.close();
  }
});

Deno.test("停止予定は観測不能時にも先に処理し、期限後の遅延応答では再着手しない", async () => {
  const q = new Queue(),
    host = new MockGVisor(),
    supervisor = new Supervisor(q, host);
  const stop = new AbortController(), states: string[] = [];
  const late = Promise.withResolvers<{ quotaAvailable: boolean }>();
  let observed = 0;
  try {
    enqueue(q, 1);
    enqueue(q, 2);
    const active = supervisor.worker.start()!;
    host.confirm = false;
    supervisor.worker.stop(active, "ref", {
      stage: "reporter",
      reason: "version",
    });
    await monitorVerified(supervisor, {
      intervalMs: 10,
      observationMs: 10,
      signal: stop.signal,
      quotaAvailable,
      observe: () => {
        observed++;
        return late.promise;
      },
      request: () => {
        throw Error("unexpected request");
      },
      record: (s) => states.push(s),
    }, () => {
      host.confirm = true;
      if (states.length >= 4) stop.abort();
      return Promise.resolve();
    });
    late.resolve({ quotaAvailable: true });
    await Promise.resolve();
    eq(observed, 1);
    eq(states.join(), "stopping,stopped,observation-unavailable,quota");
    eq(q.get(1)?.stage, "reporter");
    eq(q.get(2)?.attempt, 0);
  } finally {
    q.close();
  }
});

Deno.test("運転ループの停止は着手前照合の無応答を待たず、応答の後着も無効にする", async () => {
  const q = new Queue(), supervisor = new Supervisor(q, new MockGVisor());
  const stop = new AbortController(),
    pending = Promise.withResolvers<Response>(),
    requested = Promise.withResolvers<void>();
  try {
    enqueue(q, 1);
    const run = monitorVerified(supervisor, {
      intervalMs: 10,
      observationMs: 500,
      signal: stop.signal,
      quotaAvailable,
      observe: () => Promise.resolve({ quotaAvailable: true }),
      request: () => {
        requested.resolve();
        return pending.promise;
      },
      record: () => {
        throw Error("unexpected cycle");
      },
    });
    await requested.promise;
    stop.abort();
    await run;
    pending.resolve(Response.json(item(1)));
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    eq(q.get(1)?.attempt, 0);
  } finally {
    q.close();
  }
});

Deno.test("観測終了後から着手候補の取得までに運転が切り替わったら古い利用枠で着手しない", async () => {
  const q = new Queue(), supervisor = new Supervisor(q, new MockGVisor());
  try {
    enqueue(q, 1);
    let reads = 0;
    const result = await supervisor.tickVerified({ quotaAvailable: true }, {
      context: supervisor.observationContext(),
      signal: new AbortController().signal,
      quotaAvailable: () => {
        q.requestMode("paused");
        q.requestMode("running");
        return true;
      },
      request: () => {
        reads++;
        return Promise.resolve(Response.json(item(1)));
      },
    });
    eq(result, "stale");
    eq(reads, 0);
    eq(q.get(1)?.attempt, 0);
  } finally {
    q.close();
  }
});
Deno.test("開始直前に終了後の追記が届いたら古い開始を拒否し後続の案件は進める", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    enqueue(q, 1);
    enqueue(q, 2);
    const host = new MockGVisor(), worker = new Worker(q, host);
    const notice = {
      issue: 1,
      comment: 151,
      reporter: 123,
      created: later,
      updated: later,
      seen: later,
      delivery: "before-close",
      action: "created" as const,
      eligible: true,
    };
    const result = await startVerified(q, worker, {
      quotaAvailable,
      signal,
      request: () => {
        const other = new Queue(path);
        try {
          eq(other.github.followups.observe(notice, true, later), true);
        } finally {
          other.close();
        }
        return Promise.resolve(Response.json(item(1)));
      },
    });
    eq(result.state, "stale");
    eq(q.get(1)?.attempt, 0);
    eq(q.occupied(), false);
    q.close();
    q = new Queue(path);
    eq(q.claimCandidate()?.issue, 2);
    const second = q.claim()!;
    eq(second.issue, 2);
    q.release(second, "done", { stage: "blocked", reason: "fixture" });
    eq(q.claim(), null);
    eq(q.get(1)?.stage, "queued");
    eq(
      q.github.followups.observe(
        { ...notice, delivery: "deleted", action: "deleted", eligible: false },
        true,
        later,
      ),
      true,
    );
    eq(q.claim(), null);
    eq(q.github.followups.needsAttention(), true);
    const held = q.dashboardJobs(true).find((job) => job.issue === 1)!;
    eq(held.closurePending, true);
    eq(held.earlyFollowups, undefined);
    const edited = {
      issue: 1,
      assigned: false,
      updatedAt: later,
      state: "open",
      author: "User",
    } as const;
    eq(
      q.github.observe({ ...edited, delivery: "edited", action: "edited" }),
      true,
    );
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", edited),
      "queued",
    );
    eq(q.claimCandidate(), null);
    const reopened = { ...edited, updatedAt: "2026-12-10T08:02:00Z" };
    eq(
      q.github.observe({
        ...reopened,
        delivery: "reopened",
        action: "reopened",
      }),
      true,
    );
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", reopened),
      "queued",
    );
    eq(q.claimCandidate()?.issue, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("作業中の終了後通知は停止計画を永続化し、削除確認まで後続に枠を渡さない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    enqueue(q, 1);
    enqueue(q, 2);
    const host = new MockGVisor();
    const job = new Worker(q, host).start()!;
    eq(job.issue, 1);
    q.prepareStop(job, "reviewed-work", { stage: "qa", sha: "a".repeat(40) });
    const other = new Queue(path);
    try {
      eq(
        other.github.followups.observe(
          {
            issue: 1,
            comment: 152,
            reporter: 123,
            created: later,
            updated: later,
            seen: later,
            delivery: "after-start",
            action: "created",
            eligible: true,
          },
          true,
          later,
        ),
        true,
      );
    } finally {
      other.close();
    }
    eq(q.stopPlan(job)?.next.stage, "blocked");
    eq(q.stopPlan(job)?.ref, "reviewed-work");
    q.close();
    q = new Queue(path);
    host.confirm = false;
    const recovery = new Worker(q, host);
    eq(recovery.recover(), false);
    eq(q.occupied(), true);
    eq(q.claim(), null);
    host.confirm = true;
    eq(recovery.recover(), true);
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.hold, "github-check");
    eq(q.outbox.pending().some((op) => op.event === "qa"), false);
    eq(q.claimCandidate()?.issue, 2);
    const state = {
      issue: 1,
      assigned: false,
      updatedAt: "2026-12-10T08:02:00Z",
      state: "open",
      author: "User",
    } as const;
    eq(
      q.github.observe({
        ...state,
        action: "reopened",
        delivery: "later-open",
      }),
      true,
    );
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", state),
      "queued",
    );
    eq(q.get(1)?.hold, null);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("旧版が保持した終了後通知と稼働枠を開き直すと停止計画を一度だけ補う", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    enqueue(q, 1);
    const job = q.claim()!;
    q.close();
    const old = new DatabaseSync(path);
    try {
      old.prepare(
        "INSERT INTO github_followups VALUES(153,1,0,123,?,?,?,1,1,0)",
      ).run(later, later, later);
      old.prepare("INSERT INTO github_early_followups VALUES(153,1,1,?)").run(
        later,
      );
    } finally {
      old.close();
    }
    q = new Queue(path);
    const plan = q.stopPlan(job);
    eq(plan?.next.stage, "blocked");
    eq(q.get(1)?.hold, "github-check");
    q.close();
    q = new Queue(path);
    eq(JSON.stringify(q.stopPlan(job)), JSON.stringify(plan));
    eq(q.occupied(), true);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

for (const fault of ["quota", "abort", "unavailable"]) {
  Deno.test(
    "着手直前の環境一覧取得中に許可を失ったら試行を消費しない " + fault,
    async () => {
      const q = new Queue(),
        host = new MockGVisor(),
        worker = new Worker(q, host),
        stop = new AbortController();
      try {
        enqueue(q, 1);
        let reads = 0, permitted = true;
        const inventory = host.inventory.bind(host);
        host.inventory = () => {
          if (++reads === 2) {
            permitted = false;
            if (fault === "abort") stop.abort();
          }
          return inventory();
        };
        const result = await startVerified(q, worker, {
          signal: stop.signal,
          request: reply(item(1)),
          quotaAvailable: () => {
            if (!permitted && fault === "unavailable") throw Error("fixture");
            return permitted || fault === "abort";
          },
        });
        eq(result.state, fault === "abort" ? "aborted" : "quota");
        eq(q.get(1)?.attempt, 0);
        eq(q.occupied(), false);
        eq(host.active, undefined);
        eq(
          (await startVerified(q, worker, {
            signal,
            request: reply(item(1)),
            quotaAvailable,
          })).state,
          "started",
        );
      } finally {
        q.close();
      }
    },
  );
}
for (const phase of ["start", "handoff"]) {
  for (const fault of ["abort", "quota", "emergency"]) {
    Deno.test(
      "環境起動後に許可が失効したら担当を呼ばず、終了確認までは後続を止める " +
        phase + " " + fault,
      async () => {
        const q = new Queue(),
          host = new MockGVisor(),
          supervisor = new Supervisor(q, host),
          stop = new AbortController();
        try {
          enqueue(q, 1);
          enqueue(q, 2);
          let allowed = true, callbacks = 0, afterStop = 0;
          const original = host.start.bind(host);
          host.confirm = false;
          const revoke = () => {
            if (fault === "quota") allowed = false;
            if (fault === "abort") stop.abort();
            if (fault === "emergency") q.requestMode("emergency");
          };
          host.start = (...args) => {
            const result = original(...args);
            if (phase === "start") revoke();
            else queueMicrotask(revoke);
            return result;
          };
          const state = await supervisor.tickVerified(
            { quotaAvailable: true },
            {
              signal: stop.signal,
              quotaAvailable: () => {
                if (q.mode() === "emergency" || stop.signal.aborted) {
                  afterStop++;
                }
                return allowed;
              },
              request: reply(item(1)),
              onStarted: () => {
                callbacks++;
              },
            },
          );
          eq(callbacks, 0);
          eq(afterStop, 0);
          eq(state, "stopping");
          eq(q.occupied(), true);
          eq(q.claim(), null);
          eq(q.get(2)?.attempt, 0);
          eq(supervisor.worker.lifetime("1/1").aborted, true);
          host.confirm = true;
          eq(new Worker(q, host).recover("1/1"), true);
          eq(q.get(1)?.stage, "blocked");
          if (fault === "quota") eq(q.get(1)?.hold, "quota");
          if (fault === "emergency") eq(q.get(1)?.reason, "emergency");
          eq(host.active, undefined);
        } finally {
          q.close();
        }
      },
    );
  }
}

for (const fault of ["throw", "reject", "write", "late", "spec", "emergency"]) {
  Deno.test("担当引渡しの例外を同一世代だけに閉じ込める " + fault, async () => {
    const q = new Queue(),
      host = new MockGVisor(),
      supervisor = new Supervisor(q, host);
    const task = Promise.withResolvers<void>();
    void task.promise.catch(() => {});
    try {
      enqueue(q, 1);
      enqueue(q, 2);
      host.confirm = fault === "late";
      const prepare = q.prepareStop.bind(q);
      let writes = 0;
      q.prepareStop = (...args) => {
        if (fault === "write" && ++writes === 1) throw Error("fixture");
        return prepare(...args);
      };
      const state = await supervisor.tickVerified({ quotaAvailable: true }, {
        signal,
        quotaAvailable,
        request: reply(item(1)),
        onStarted: () => {
          if (fault === "throw") throw Error("private");
          return task.promise;
        },
      });
      eq(state, fault === "throw" ? "stopping" : "started");
      if (fault === "late") {
        eq(
          supervisor.worker.stop(q.get(1)!, "one", {
            stage: "blocked",
            reason: "fixture",
          }),
          true,
        );
        eq(
          await supervisor.tickVerified({ quotaAvailable: true }, {
            signal,
            quotaAvailable,
            request: reply(item(2)),
          }),
          "started",
        );
      }
      if (fault === "spec") {
        q.prepareStop(q.get(1)!, "one", {
          stage: "blocked",
          reason: "decision",
          hold: "spec",
        });
      }
      if (fault === "emergency") q.requestMode("emergency");
      task.reject(Error("private"));
      await new Promise((r) => setTimeout(r, 0));
      if (fault === "late") {
        eq(supervisor.worker.lifetime("2/1").aborted, false);
        eq(q.stopPlan(q.get(2)!), null);
        return;
      }
      eq(supervisor.worker.lifetime("1/1").aborted, true);
      if (fault === "write") {
        eq(writes, 1);
        eq(supervisor.recoverPending(), "stopping");
        eq(writes, 2);
      }
      eq(q.occupied(), true);
      eq(q.claim(), null);
      host.confirm = true;
      eq(new Worker(q, host).recover("1/1"), true);
      eq(q.get(1)?.stage, "blocked");
      eq(
        q.get(1)?.reason,
        fault === "spec"
          ? "decision"
          : fault === "emergency"
          ? "emergency"
          : "role handoff unconfirmed",
      );
      eq(q.get(2)?.attempt, 0);
    } finally {
      q.close();
    }
  });
}
