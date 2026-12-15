import { DatabaseSync } from "node:sqlite";
import { watchActiveIssue } from "./active_issue_monitor.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { monitorServices } from "./service_monitor.ts";
import {
  eq,
  issue,
  signedDelivery,
  state,
  updatedAt,
} from "./testing/signed_case.ts";
import { reviewIntake } from "./review_intake.ts";

const report = {
  ...state,
  user: { id: 55, type: "User" },
  title: "synthetic-active-title",
  body: "synthetic-active-body",
};
const reply = (patch: object = {}): typeof fetch => () =>
  Promise.resolve(Response.json({ ...report, ...patch }));
async function setup(q: Queue) {
  eq((await (await signedDelivery())(q)).status, 202);
  const inspect = await reviewIntake(q, ["inspect", String(issue)], reply());
  if (!inspect.ok || !("ref" in inspect)) throw Error("No approval target");
  eq((await reviewIntake(q, ["accept", inspect.ref], reply())).ok, true);
  const host = new MockGVisor(), worker = new Worker(q, host);
  const job = worker.start()!;
  eq(job.issue, issue);
  return { host, worker, job };
}
async function once(q: Queue, request: typeof fetch) {
  const stop = new AbortController();
  let result = "";
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    await monitorServices(
      q,
      { activeIssue: { intervalMs: 1000, config: { request } } },
      stop.signal,
      (s) => {
        result = s.state;
        stop.abort();
      },
    );
    return result;
  } finally {
    clearTimeout(timer);
  }
}

Deno.test("未解決一覧から消えた作業中の案件を個別に確認し、再起動後もQA移行を抑止する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const { host, job } = await setup(q);
    q.prepareStop(job, "checkpoint", { stage: "qa", sha: "a".repeat(40) });
    const peer = new Queue(path);
    try {
      eq(
        await once(peer, (url, init) => {
          eq(String(url), state.repository_url + "/issues/" + issue);
          eq(init?.method, "GET");
          return reply({ state: "closed" })(url, init);
        }),
        "unconfirmed",
      );
    } finally {
      peer.close();
    }
    eq(q.stopPlan(job)?.next.stage, "blocked");
    eq(q.stopPlan(job)?.ref, "checkpoint");
    eq(q.github.get(issue)?.revision, 2);
    eq(q.github.restricted(issue), true);
    eq(q.dashboardJobs().length, 0);
    q.close();
    q = new Queue(path);
    host.confirm = false;
    const worker = new Worker(q, host);
    eq(worker.recover(), false);
    eq(q.occupied(), true);
    host.confirm = true;
    eq(worker.recover(), true);
    eq(q.outbox.pending().some((op) => op.event === "qa"), false);
    eq(q.get(issue)?.hold, "github-check");
    let reads = 0;
    const unexpected = () => {
      reads++;
      return Promise.reject(Error("Unnecessary read"));
    };
    eq(await once(q, unexpected), "unconfirmed");
    eq(q.github.get(issue)?.action, "active-check");
    eq(
      q.github.confirm(issue, 2, "normal", {
        issue,
        assigned: false,
        state: "open",
        updatedAt,
        author: "User",
      }),
      "stale",
    );
    eq(
      q.github.confirm(issue, 2, "normal", {
        issue,
        assigned: false,
        state: "closed",
        updatedAt,
        author: "User",
      }),
      "closed",
    );
    eq(await once(q, unexpected), "idle");
    eq(reads, 0);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("個別照会で確認した終了時刻より後、最終更新より前の追記は終了確定後に再評価する", async () => {
  const q = new Queue();
  try {
    const { worker } = await setup(q);
    const closed = "2026-12-10T12:00:01Z",
      posted = "2026-12-10T12:00:02Z",
      latest = "2026-12-10T12:00:03Z";
    eq(
      await once(
        q,
        reply({ state: "closed", closed_at: closed, updated_at: latest }),
      ),
      "unconfirmed",
    );
    const notice = {
      issue,
      comment: 83,
      reporter: 55,
      created: posted,
      updated: posted,
      seen: latest,
      delivery: "post-close",
      action: "created",
      eligible: true,
    } as const;
    eq(
      q.github.followups.observe(
        {
          ...notice,
          comment: 82,
          created: updatedAt,
          delivery: "before-close",
        },
        true,
        closed,
      ),
      undefined,
    );
    eq(q.github.followups.observe(notice, true, closed), true);
    eq(q.github.followups.list().length, 0);
    eq(worker.recover(), true);
    eq(
      q.github.confirm(issue, 2, "normal", {
        issue,
        assigned: false,
        state: "closed",
        updatedAt: latest,
        closedAt: closed,
        author: "User",
      }),
      "closed",
    );
    eq(q.github.followups.list()[0]?.comment, 83);
    eq(q.claimCandidate(), null);
  } finally {
    q.close();
  }
});

Deno.test("404と410は閉鎖を推定せず保留し、制限や一時障害では受付版を変更しない", async () => {
  for (const status of [403, 404, 410, 429, 503]) {
    const q = new Queue();
    try {
      const { job, worker } = await setup(q);
      const absent = status === 404 || status === 410;
      eq(
        await once(q, () => Promise.resolve(new Response(null, { status }))),
        absent ? "unconfirmed" : "unavailable",
      );
      eq(!!q.stopPlan(job), absent);
      if (!absent) {
        eq(q.github.approvedVersion(issue), updatedAt);
        continue;
      }
      eq(q.github.get(issue)?.action, "unavailable");
      eq(worker.recover(), true);
      eq(
        q.github.confirm(issue, 2, "normal", {
          issue,
          assigned: false,
          state: "open",
          updatedAt,
          author: "User",
        }),
        "queued",
      );
    } finally {
      q.close();
    }
  }
});

Deno.test("担当者・同秒変更・照合不能を保留し、古い時刻と運転切替後の遅着を採用しない", async () => {
  for (
    const patch of [{ assignees: [{ id: 55 }] }, { body: "edited" }, {
      user: null,
    }]
  ) {
    const q = new Queue();
    try {
      const { job } = await setup(q);
      eq(await once(q, reply()), "processed");
      eq(
        await once(q, reply({ ...patch, updated_at: "2026-12-10T11:59:59Z" })),
        "waiting",
      );
      eq(
        await once(q, async (url, init) => {
          q.requestMode("paused");
          q.requestMode("running");
          return await reply(patch)(url, init);
        }),
        "waiting",
      );
      eq(q.github.get(issue), undefined);
      eq(!!q.stopPlan(job), false);
      q.requestMode("paused");
      eq(await once(q, reply(patch)), "unconfirmed");
      eq(q.stopPlan(job)?.next.stage, "blocked");
      eq(q.github.get(issue)?.revision, 2);
    } finally {
      q.close();
    }
  }
});

Deno.test("個別照会が無応答でも別接続で緊急停止でき、終了後の応答は取り込まない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new Queue(path);
  const stop = new AbortController(),
    started = Promise.withResolvers<void>(),
    late = Promise.withResolvers<Response>();
  const timer = setTimeout(() => {
    stop.abort();
    started.reject(Error("No active read"));
  }, 3000);
  try {
    const { worker } = await setup(q);
    let calls = 0;
    const running = monitorServices(
      peer,
      {
        activeIssue: {
          intervalMs: 50,
          config: {
            request: () => {
              calls++;
              started.resolve();
              return late.promise;
            },
          },
        },
      },
      stop.signal,
      () => {},
    );
    await started.promise;
    eq(q.requestMode("emergency"), true);
    eq(worker.recover(), true);
    eq(q.occupied(), false);
    stop.abort();
    await running;
    late.resolve(Response.json({ ...report, state: "closed" }));
    await new Promise((r) => setTimeout(r, 0));
    eq(q.github.get(issue), undefined);
    eq(q.mode(), "emergency");
    await once(peer, () => {
      calls++;
      return reply()("https://example.invalid");
    });
    eq(calls, 1);
  } finally {
    clearTimeout(timer);
    stop.abort();
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("別の試行・受信版・停止要求と競合した場合、遅れた閉鎖結果で上書きしない", async () => {
  for (const cause of ["next", "notice", "emergency"]) {
    const q = new Queue();
    try {
      const { job, worker } = await setup(q);
      eq(
        await once(q, async (url, init) => {
          if (cause === "next") {
            eq(
              worker.stop(job, "checkpoint", {
                stage: "failed",
                reason: "synthetic",
              }),
              true,
            );
            eq(worker.start()?.attempt, 2);
          } else if (cause === "notice") {
            q.github.observe({
              issue,
              assigned: false,
              action: "edited",
              state: "open",
              updatedAt,
              delivery: "later",
            });
          } else q.requestMode("emergency");
          return await reply({ state: "closed" })(url, init);
        }),
        "waiting",
      );
      if (cause === "notice") eq(q.github.get(issue)?.action, "edited");
      else eq(q.github.get(issue), undefined);
      if (cause === "next") eq(q.workingJob()?.attempt, 2);
    } finally {
      q.close();
    }
  }
});
Deno.test("単独監視は誤った起動引数や空の台帳を初期化せず、監視開始前の中止も尊重する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let calls = 0;
  const stop = new AbortController();
  const request = () => {
    calls++;
    throw Error("unexpected");
  };
  try {
    for (
      const args of [
        [path, "1000"],
        [path + "-missing", "1000"],
        [path, "0"],
        [path, "1e3"],
        [path, "2147483648"],
        [path, "1", "extra"],
      ]
    ) {
      let failed = false;
      try {
        await watchActiveIssue(args, stop.signal, () => stop.abort(), request);
      } catch {
        failed = true;
      }
      eq(failed, true);
    }
    eq(Deno.statSync(path).size, 0);
    let missing = false;
    try {
      Deno.statSync(path + "-missing");
    } catch (e) {
      missing = e instanceof Deno.errors.NotFound;
    }
    eq(missing, true);
    stop.abort();
    await watchActiveIssue([path, "1000"], stop.signal, () => {}, request);
    eq(calls, 0);
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("単独監視は起動時の緊急停止中に照会せず、再開後の担当変更だけで停止予約する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    const { worker } = await setup(q);
    eq(q.requestMode("emergency"), true);
    let calls = 0;
    const run = async () => {
      const cycle = new AbortController();
      let result = "";
      await watchActiveIssue(
        [path, "1000"],
        AbortSignal.any([stop.signal, cycle.signal]),
        (state) => {
          result = state;
          cycle.abort();
        },
        (url, init) => {
          calls++;
          return reply({ assignees: [{ id: 1 }] })(url, init);
        },
      );
      return result;
    };
    eq(await run(), "waiting");
    eq(calls, 0);
    eq(q.requestMode("running"), false);
    eq(worker.recover(), true);
    eq(q.requestMode("running"), true);
    eq(q.get(issue)?.hold, "interrupted");
    eq(worker.start(), null);
    eq(q.resume(issue, "operator-decision", "rechecked"), true);
    const job = worker.start()!;
    eq(job.attempt, 2);
    eq(await run(), "unconfirmed");
    eq(calls, 1);
    eq(q.stopPlan(job)?.next.stage, "blocked");
  } finally {
    clearTimeout(timer);
    q.close();
    Deno.removeSync(path);
  }
});
const closeTime = "2026-12-10T12:00:01Z", laterTime = "2026-12-10T12:00:03Z";
const earlyNotice = {
  issue,
  comment: 33,
  reporter: 55,
  created: laterTime,
  updated: laterTime,
  seen: laterTime,
  delivery: "early-only",
  action: "created",
  eligible: true,
} as const;
const closedReport = {
  state: "closed",
  updated_at: laterTime,
  closed_at: closeTime,
};
const recoverClose = ["check-closure", String(issue)];

Deno.test("終了通知が欠落しても早着した追記と公開時刻を照合し、削除確認と手動承認を経て再評価へ回す", async () => {
  const q = new Queue();
  try {
    const { worker } = await setup(q);
    let requests = 0;
    const exact: typeof fetch = (url, init) => {
      requests++;
      return reply(closedReport)(url, init);
    };
    eq(q.github.followups.observe(earlyNotice, true, closeTime), true);
    eq((await reviewIntake(q, recoverClose, exact)).ok, false);
    eq(requests, 0);
    eq(worker.recover(), true);
    for (
      const patch of [{ state: "open" }, { closed_at: null }, {
        closed_at: laterTime,
      }, { updated_at: updatedAt }]
    ) {
      eq(
        (await reviewIntake(
          q,
          recoverClose,
          reply({ ...closedReport, ...patch }),
        )).ok,
        false,
      );
      eq(q.github.get(issue), undefined);
    }
    const result = await reviewIntake(q, recoverClose, exact);
    eq(result.ok, true);
    eq(q.github.get(issue)?.action, "closure-check");
    eq(
      q.github.confirm(issue, 2, "normal", {
        issue,
        assigned: false,
        state: "closed",
        updatedAt: laterTime,
        author: "User",
      }),
      "stale",
    );
    eq(q.github.followups.list().length, 0);
    eq((await reviewIntake(q, recoverClose, exact)).ok, false);
    eq(requests, 1);
    const inspect = await reviewIntake(q, ["inspect", String(issue)], exact);
    if (!inspect.ok || !("ref" in inspect)) {
      throw Error("Expected manual review");
    }
    const accept = ["accept", inspect.ref];
    eq(
      (await reviewIntake(
        q,
        accept,
        reply({ ...closedReport, closed_at: laterTime }),
      )).ok,
      false,
    );
    eq(q.github.followups.list().length, 0);
    eq((await reviewIntake(q, accept, exact)).ok, true);
    eq(q.github.followups.list()[0]?.comment, 33);
    eq(q.claimCandidate(), null);
  } finally {
    q.close();
  }
});

Deno.test("追記の照合中の運転切替、別の終了時刻や正式通知を遅れた取得結果で上書きしない", async () => {
  for (const change of ["mode", "different", "webhook"]) {
    const q = new Queue();
    try {
      const { worker } = await setup(q);
      eq(q.github.followups.observe(earlyNotice, true, closeTime), true);
      eq(worker.recover(), true);
      let calls = 0;
      const result = await reviewIntake(q, recoverClose, (url, init) => {
        if (change === "mode") {
          q.requestMode("paused");
          q.requestMode("running");
        } else if (change === "different") {
          q.github.followups.observe(
            { ...earlyNotice, delivery: "other", comment: 34 },
            true,
            laterTime,
          );
        } else {q.github.observe({
            issue,
            action: "closed",
            state: "closed",
            assigned: false,
            delivery: "late-close",
            updatedAt: laterTime,
            closedAt: closeTime,
          });}
        calls++;
        return reply(closedReport)(url, init);
      });
      eq(calls, 1);
      eq(result.ok, false);
      eq(
        q.github.get(issue)?.action,
        change === "webhook" ? "closed" : undefined,
      );
      eq(q.github.followups.list().length, 0);
    } finally {
      q.close();
    }
  }
});
Deno.test("作業中に確認した終了と別の終了を同じ更新時刻だけで承認しない", async () => {
  const q = new Queue();
  try {
    const { worker } = await setup(q);
    eq(await once(q, reply(closedReport)), "unconfirmed");
    eq(q.github.followups.observe(earlyNotice, true, closeTime), true);
    eq(worker.recover(), true);
    const inspected = await reviewIntake(
      q,
      ["inspect", String(issue)],
      reply(closedReport),
    );
    if (!inspected.ok || !("ref" in inspected)) throw Error("Expected review");
    for (const closed_at of [laterTime, null]) {
      const changed = reply({ ...closedReport, closed_at });
      eq((await reviewIntake(q, ["accept", inspected.ref], changed)).ok, false);
      eq(
        (await reviewIntake(q, ["inspect", String(issue)], changed)).ok,
        false,
      );
      eq(q.github.followups.list().length, 0);
    }
    eq(
      (await reviewIntake(q, ["accept", inspected.ref], reply(closedReport)))
        .ok,
      true,
    );
    eq(q.github.followups.list()[0]?.comment, 33);
  } finally {
    q.close();
  }
});
Deno.test("照合後に古い通知または同じ終了の通知が届いても受付版だけを更新し、別の終了には追記を移さない", async () => {
  for (const order of ["older", "same", "different", "reopened"]) {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      const { worker } = await setup(q);
      eq(q.github.followups.observe(earlyNotice, true, closeTime), true);
      eq(worker.recover(), true);
      eq((await reviewIntake(q, recoverClose, reply(closedReport))).ok, true);
      const inspect = ["inspect", String(issue)];
      const prior = await reviewIntake(q, inspect, reply(closedReport));
      if (!prior.ok || !("ref" in prior)) throw Error("Expected review");
      const open = order === "older" || order === "reopened";
      const boundary = order === "different" ? laterTime : closeTime;
      eq(
        q.github.observe({
          issue,
          delivery: "delayed",
          action: open ? (order === "older" ? "edited" : "reopened") : "closed",
          state: open ? "open" : "closed",
          assigned: false,
          updatedAt: order === "older" ? updatedAt : laterTime,
          closedAt: open ? undefined : boundary,
        }),
        true,
      );
      q.close();
      q = new Queue(path);
      eq(
        (await reviewIntake(q, ["accept", prior.ref], reply(closedReport))).ok,
        false,
      );
      const request = order === "reopened"
        ? reply({ updated_at: laterTime })
        : reply({ ...closedReport, closed_at: boundary });
      const latest = await reviewIntake(q, inspect, request);
      if (!latest.ok || !("ref" in latest)) {
        throw Error("Lost review after " + order);
      }
      eq(latest.revision, 3);
      eq((await reviewIntake(q, ["accept", latest.ref], request)).ok, true);
      eq(
        q.github.followups.list().length,
        order === "older" || order === "same" ? 1 : 0,
      );
      eq(q.outbox.pending("github").length, 0);
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  }
});
Deno.test("遅れた終了通知の追記引継ぎが中断したら配送記録も取消し、再起動後の再配送で一度だけ反映する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const { worker } = await setup(q);
    eq(q.github.followups.observe(earlyNotice, true, closeTime), true);
    eq(worker.recover(), true);
    eq((await reviewIntake(q, recoverClose, reply(closedReport))).ok, true);
    const late = await signedDelivery("issues", {
      action: "closed",
      repository: { full_name: "Floorp-Projects/Floorp" },
      issue: { ...report, ...closedReport },
      sender: { id: 321, type: "User" },
    });
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TRIGGER fail_carry BEFORE UPDATE OF intake ON github_followups BEGIN SELECT RAISE(ABORT,'stop'); END;",
      );
      eq((await late(q, "late")).status, 503);
      eq(q.github.get(issue)?.revision, 2);
      eq(q.github.matchesClosure(issue, 2, closeTime, true), true);
      db.exec("DROP TRIGGER fail_carry");
    } finally {
      db.close();
    }
    q.close();
    q = new Queue(path);
    eq((await late(q, "late")).status, 202);
    eq((await late(q, "late")).status, 204);
    eq(q.github.get(issue)?.revision, 3);
    const inspect = await reviewIntake(
      q,
      ["inspect", String(issue)],
      reply(closedReport),
    );
    if (!inspect.ok || !("ref" in inspect)) throw Error("Expected review");
    eq(
      (await reviewIntake(q, ["accept", inspect.ref], reply(closedReport))).ok,
      true,
    );
    eq(q.github.followups.list().length, 1);
    eq(q.github.followups.list()[0]?.comment, 33);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
