import { deferOpening } from "./testing/manual_intake.ts";
import { initializeReceiver, openReceiver } from "./receiver_store.ts";
import { DatabaseSync } from "node:sqlite";
import { watchQueue } from "./queue_monitor.ts";
import { reviewActiveIssue } from "./github_scheduling.ts";
import { reviewIntake } from "./review_intake.ts";
import { monitorServices } from "./service_monitor.ts";
import { openingAuthority } from "./opening_authority.ts";
import { reviewOpenings } from "./github_openings.ts";
import { Queue, REPO } from "./queue.ts";
import { readReviewedIssue } from "./github_reader.ts";
import { startVerified } from "./github_scheduling.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { TrackingFixture } from "./testing/services.ts";
import { deliverServices } from "./service_delivery.ts";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected classification flow");
}
const authority = "reviewed-fixture", origin = "https://review.example.invalid";
const signal = new AbortController().signal;
const issue = 88, updatedAt = "2026-12-10T08:00:00Z";
const subject = {
  issue,
  updatedAt,
  state: "open" as const,
  assigned: false,
  author: "User" as const,
  revision: 1,
  repo: REPO,
};
const manual = () =>
  Promise.resolve(Response.json({
    number: issue,
    repository_url: "https://api.github.com/repos/" + REPO,
    state: "open",
    updated_at: updatedAt,
    assignees: [],
    user: { type: "User", id: 42 },
    title: "fixture-title",
    body: "fixture-body",
  }));
const config = { origin, authority, manual, limit: 10, timeoutMs: 1500 };
const { contentDigest } = await readReviewedIssue(issue, signal, manual);
const decision = {
  ...subject,
  contentDigest,
  record: 11,
  authority,
  verdict: "normal",
};
function answer(req: Request, value = decision) {
  const [reservation, step] = new URL(req.url).pathname.split("/").slice(-2);
  return {
    authority,
    reservation,
    step: Number(step),
    state: "decided",
    decision: value,
  };
}
function receive(q: Queue) {
  q.github.observe({
    issue,
    updatedAt,
    assigned: false,
    state: "open",
    delivery: "new",
    action: "opened",
  });
}
Deno.test("共通判定元で初回・確定前の照合後、着手前に最新記録を再取得し、原文や期待値を送信しない", async () => {
  for (const mode of ["same", "changed", "withdrawn", "extra"]) {
    const q = new Queue(), host = new MockGVisor();
    try {
      receive(q);
      const posts: string[] = [], gets: string[] = [];
      const { openings, readOpening } = openingAuthority({
        ...config,
        request: async (req) => {
          check(
            req.credentials === "omit" && req.redirect === "error" &&
              req.cache === "no-store",
          );
          if (req.method === "POST") {
            posts.push(req.url);
            const sent = await req.json();
            check(
              Object.keys(sent).sort().join() ===
                "assigned,author,authority,issue,repo,revision,state,updatedAt",
            );
            for (
              const [key, value] of Object.entries({ ...subject, authority })
            ) check(sent[key] === value);
            return Response.json(answer(req));
          }
          check(req.method === "GET" && !req.body);
          gets.push(req.url);
          return Response.json(
            mode === "same"
              ? decision
              : mode === "changed"
              ? { ...decision, contentDigest: "sha256:" + "a".repeat(64) }
              : mode === "withdrawn"
              ? { ...decision, verdict: "security" }
              : { ...decision, note: "unexpected" },
          );
        },
      });
      check((await reviewOpenings(q, openings, signal)).queued === 1);
      check(
        posts.length === 2 &&
          posts[0].startsWith(origin + "/v1/openings/requests/") &&
          posts[0].endsWith("/1") && posts[1] === posts[0].slice(0, -1) + "2",
      );
      const start = await startVerified(q, new Worker(q, host), {
        signal,
        request: manual,
        readOpening,
        quotaAvailable: () => true,
      });
      check(
        gets.join() === origin + "/v1/openings/current/88" &&
          !!host.active === (mode === "same"),
      );
      check(start.state === (mode === "same" ? "started" : "held"));
      if (mode === "withdrawn") {
        check(
          q.get(issue)?.hold === "security" &&
            q.github.referrals.pending().length === 1,
        );
      }
    } finally {
      q.close();
    }
  }
});
Deno.test("判定元で機密決定後に応答消失。再起動後は同じ依頼だけ照合し、別段階・欠落で新規依頼しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    receive(q);
    const calls: string[] = [];
    let receipt: ReturnType<typeof answer> | undefined;
    const service = () =>
      openingAuthority({
        ...config,
        request: (req) => {
          calls.push(req.method + " " + req.url);
          if (req.method === "POST") {
            receipt = answer(req, { ...decision, verdict: "security" });
            return Promise.reject(Error("lost"));
          }
          if (calls.length === 2) {
            return Promise.resolve(new Response(null, { status: 404 }));
          }
          return Promise.resolve(
            Response.json(
              calls.length === 3 ? { ...receipt, step: 2 } : receipt,
            ),
          );
        },
      }).openings;
    check((await reviewOpenings(q, service(), signal)).held === 1);
    q.close();
    q = new Queue(path);
    for (let i = 0; i < 2; i++) {
      check(
        (await reviewOpenings(q, service(), signal)).held === 1 &&
          !q.get(issue) && !q.outbox.pending().length,
      );
    }
    check((await reviewOpenings(q, service(), signal)).isolated === 1);
    check(
      calls.length === 4 &&
        calls.slice(1).every((c) => c === calls[0].replace("POST", "GET")),
    );
    check(
      q.get(issue)?.hold === "security" &&
        q.github.privateHandoffs()[0].record === 11 &&
        !q.outbox.pending().length,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("配信準備後に判定撤回を観測したら公開処理を止めて送信回数を保持", async () => {
  const q = new Queue(),
    ledger = new TrackingLedger(":memory:"),
    cloud = new TrackingFixture();
  try {
    receive(q);
    const { openings, readOpening } = openingAuthority({
      ...config,
      request: (req) =>
        Promise.resolve(Response.json(
          req.method === "POST"
            ? answer(req)
            : cloud.reads
            ? { ...decision, verdict: "security" }
            : decision,
        )),
    });
    check((await reviewOpenings(q, openings, signal)).queued === 1);
    await deliverServices(q, {
      tracking: { ...cloud.options(q), ledger, spaceKey: "DEMO" },
      readOpening,
    }, signal);
    check(
      cloud.reads > 0 && !cloud.writes.length &&
        q.get(issue)?.hold === "security" &&
        q.github.referrals.pending().length === 1 &&
        !q.openingProof(issue) && q.github.restricted(issue) &&
        q.outbox.pending().every((o) => o.tries === 0),
    );
  } finally {
    ledger.close();
    q.close();
  }
});
Deno.test("作業中に判定元で承認が撤回されたら QA を停止し、古い運転版の遅着は適用しない", async () => {
  for (const mode of ["same", "changed", "unavailable", "late"]) {
    const q = new Queue(), host = new MockGVisor();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      receive(q);
      let reads = 0;
      const { openings, activeIssue } = openingAuthority({
        ...config,
        request: (req) => {
          if (req.method === "POST") {
            return Promise.resolve(Response.json(answer(req)));
          }
          reads++;
          if (mode === "late") {
            q.requestMode("paused");
            q.requestMode("running");
          }
          if (mode === "unavailable") {
            return Promise.reject(Error("unavailable"));
          }
          return Promise.resolve(
            Response.json(
              mode === "same" ? decision : { ...decision, record: 22 },
            ),
          );
        },
      });
      check((await reviewOpenings(q, openings, signal)).queued === 1);
      const worker = new Worker(q, host), job = worker.start()!;
      check(job.issue === issue);
      let state = "";
      await monitorServices(
        q,
        { activeIssue: { config: activeIssue, intervalMs: 1000 } },
        controller.signal,
        (r) => {
          state = r.state;
          controller.abort();
        },
      );
      check(reads === 1);
      if (mode === "same" || mode === "late") {
        check(
          state === (mode === "same" ? "processed" : "waiting") &&
            !q.stopPlan(job),
        );
      } else {
        check(
          state === "unconfirmed" &&
            q.stopPlan(job)?.next.stage === "blocked" && q.occupied() &&
            q.dashboardJobs().length === 0,
        );
        host.confirm = false;
        check(!worker.recover() && q.occupied());
        host.confirm = true;
        check(
          worker.recover() && !q.occupied() &&
            q.get(issue)?.hold === "github-check",
        );
      }
    } finally {
      clearTimeout(timer);
      q.close();
    }
  }
});
Deno.test("作業中の機密再判定は非公開引継ぎと停止予約を同時に残し、再起動後の通常承認を拒否", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const peer = new Queue(path);
  const stop = new AbortController();
  const host = new MockGVisor();
  try {
    receive(q);
    const { openings, activeIssue } = openingAuthority({
      ...config,
      request: (req) =>
        Promise.resolve(Response.json(
          req.method === "POST"
            ? answer(req)
            : { ...decision, record: 24, verdict: "security" },
        )),
    });
    check((await reviewOpenings(q, openings, signal)).queued === 1);
    const job = new Worker(q, host).start()!;
    q.prepareStop(job, "checkpoint", { stage: "qa", sha: "a".repeat(40) });
    let outcome = "";
    await monitorServices(
      peer,
      { activeIssue: { config: activeIssue, intervalMs: 100 } },
      stop.signal,
      (r) => {
        outcome = r.state;
        stop.abort();
      },
    );
    check(
      outcome === "unconfirmed" && q.get(issue)?.hold === "security" &&
        q.stopPlan(job)?.next.stage === "blocked" && q.occupied(),
    );
    check(
      q.github.referrals.pending().length === 1 &&
        q.dashboardJobs().length === 0 && !q.openingProof(issue) &&
        !q.github.list().length,
    );
    q.close();
    q = new Queue(path);
    check(
      q.github.referrals.pending().length === 1 && q.github.restricted(issue) &&
        q.github.confirm(issue, 2, "normal", subject) === "stale",
    );
    const worker = new Worker(q, host);
    host.confirm = false;
    check(!worker.recover() && q.occupied());
    host.confirm = true;
    check(
      worker.recover() && !q.occupied() && q.get(issue)?.hold === "security" &&
        !q.claimCandidate(),
    );
    check(
      !q.outbox.pending().length &&
        !q.github.observe({ ...subject, action: "edited", delivery: "later" }),
    );
  } finally {
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("判定元の転送、過大・部分・不正応答、別主体、追加項目を採用しない", async () => {
  for (
    const url of [
      "http://review.example.invalid",
      origin + "/path",
      origin + "?query",
      origin + "#anchor",
    ]
  ) {
    let rejected = false;
    try {
      openingAuthority({ ...config, origin: url });
    } catch {
      rejected = true;
    }
    check(rejected);
  }
  const json = { "content-type": "application/json" };
  for (
    const response of [
      new Response(null, { status: 302, headers: { location: origin } }),
      Response.json(decision, { status: 206 }),
      Response.json(decision, { headers: { "content-range": "bytes 0-3/10" } }),
      Response.json(decision, { headers: { "content-length": "99" } }),
      Response.json(decision, { headers: { "content-encoding": "gzip" } }),
      new Response(" ".repeat(8192) + JSON.stringify(decision), {
        headers: json,
      }),
      new Response(JSON.stringify(decision)),
      new Response(Uint8Array.of(255), { headers: json }),
      Response.json({ ...decision, authority: "other" }),
      Response.json({ ...decision, body: "synthetic-extra" }),
      Response.json({ ...decision, issue: issue + 1 }),
      Response.json({ ...decision, revision: 0 }),
      Response.json({ ...decision, record: 0 }),
    ]
  ) {
    const { readOpening } = openingAuthority({
      ...config,
      request: () => Promise.resolve(response),
    });
    check(await readOpening.automatic(issue, signal) === null);
  }
});
Deno.test("判定本文の受信中断と期限後に届いた応答は破棄し、後続の照合を妨げない", async () => {
  for (const late of [false, true]) {
    const waiting = Promise.withResolvers<Response>();
    let cancelled = false, calls = 0;
    const response = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
    const { readOpening } = openingAuthority({
      ...config,
      timeoutMs: 100,
      request: () =>
        ++calls === 1
          ? (late ? waiting.promise : Promise.resolve(response))
          : Promise.resolve(Response.json(decision)),
    });
    check(await readOpening.automatic(issue, signal) === null);
    if (late) waiting.resolve(response);
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(
      cancelled && (await readOpening.automatic(issue, signal))?.record === 11,
    );
  }
});
Deno.test("非公開引継ぎの記録失敗時は通常承認と公開を止め、再起動後の隔離で一度だけ登録", async () => {
  for (const fault of ["IGNORE", "ABORT, 'offline'"]) {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    const db = new DatabaseSync(path);
    try {
      receive(q);
      const { openings, activeIssue } = openingAuthority({
        ...config,
        request: (req) =>
          Promise.resolve(Response.json(
            req.method === "POST"
              ? answer(req)
              : { ...decision, record: 54, verdict: "security" },
          )),
      });
      check((await reviewOpenings(q, openings, signal)).queued === 1);
      const host = new MockGVisor(), worker = new Worker(q, host);
      const job = worker.start()!;
      db.exec(
        "CREATE TRIGGER fail_private BEFORE INSERT ON private_referrals BEGIN SELECT RAISE(" +
          fault + "); END",
      );
      check(
        await reviewActiveIssue(q, { ...activeIssue, signal }) ===
          "unconfirmed",
      );
      check(
        q.github.referrals.pending().length === 0 &&
          q.stopPlan(job)?.next.stage === "blocked" &&
          !q.dashboardJobs().length,
      );
      check(
        worker.recover() && q.github.get(issue)?.action === "private-check",
      );
      check(
        q.github.confirm(issue, 2, "normal", subject) === "stale" &&
          !q.claimCandidate(),
      );
      check(
        !q.github.observe({ ...subject, action: "edited", delivery: "later" }),
      );
      let reads = 0;
      check(
        !(await reviewIntake(q, ["inspect", String(issue)], () => {
          reads++;
          return manual();
        })).ok && !reads,
      );
      check(
        !(await reviewIntake(q, ["quarantine", String(issue), "2"])).ok &&
          q.github.get(issue)?.revision === 2,
      );
      db.exec("DROP TRIGGER fail_private");
      q.close();
      q = new Queue(path);
      check((await reviewIntake(q, ["quarantine", String(issue), "2"])).ok);
      check(
        q.github.referrals.pending().length === 1 &&
          !q.outbox.pending().length && q.get(issue)?.hold === "security",
      );
      check(!(await reviewIntake(q, ["quarantine", String(issue), "2"])).ok);
    } finally {
      db.close();
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("単独巡回は新着だけを二段階で判定し、稼働中の照合は読取だけで撤回を検出する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  let revoked = false;
  const calls: string[] = [];
  const run = async (mode: string) => {
    const stop = new AbortController();
    let result = "";
    await watchQueue(
      [
        mode,
        path,
        "1000",
        origin,
        authority,
        "1500",
        ...(mode === "openings" ? ["5"] : []),
      ],
      stop.signal,
      (state) => {
        result = state;
        stop.abort();
      },
      manual,
      async (req: Request) => {
        calls.push(req.method + " " + req.url);
        if (req.method === "GET") {
          return Response.json(
            revoked ? { ...decision, verdict: "security" } : decision,
          );
        }
        const data = await req.json();
        check(!Object.hasOwn(data, "body") && !Object.hasOwn(data, "title"));
        return Response.json(answer(req));
      },
    );
    return result;
  };
  try {
    receive(q);
    check(q.requestMode("paused"));
    check(await run("openings") === "waiting" && calls.length === 0);
    check(q.requestMode("running"));
    check(await run("openings") === "processed");
    check(
      calls.join().startsWith("POST " + origin) &&
        calls.filter((c) => c.startsWith("POST")).length === 2,
    );
    const job = new Worker(q, new MockGVisor()).start()!;
    check(job.issue === issue && q.requestMode("paused"));
    check(await run("verifiedActive") === "processed" && !q.stopPlan(job));
    revoked = true;
    check(
      await run("verifiedActive") === "unconfirmed" &&
        q.stopPlan(job)?.next.stage === "blocked",
    );
    check(
      calls.slice(2).join() ===
        [1, 2].map(() => "GET " + origin + "/v1/openings/current/" + issue)
          .join(),
    );
    check(q.occupied());
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("単独の判定巡回を再起動しても応答消失した依頼を再送しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  const calls: string[] = [];
  let receipt: ReturnType<typeof answer> | undefined;
  try {
    receive(q);
    for (let i = 0; i < 3; i++) {
      const stop = new AbortController();
      await watchQueue(
        ["openings", path, "1000", origin, authority, "1500", "5"],
        stop.signal,
        () => stop.abort(),
        manual,
        (req: Request) => {
          calls.push(req.method + " " + req.url);
          if (req.method === "POST") {
            receipt = answer(req, { ...decision, verdict: "security" });
            return Promise.reject(Error("private"));
          }
          return Promise.resolve(
            i === 1
              ? new Response(null, { status: 404 })
              : Response.json(receipt),
          );
        },
      );
      check(!q.outbox.pending().length);
      if (i < 2) check(!q.get(issue));
    }
    check(
      calls.length === 3 &&
        calls.slice(1).every((c) => c === calls[0].replace("POST", "GET")),
    );
    check(q.get(issue)?.hold === "security");
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("重複する判定を含む応答は承認せず、同じ判定の照会だけで復旧する", async () => {
  const q = new Queue();
  try {
    receive(q);
    const calls: string[] = [];
    let original: ReturnType<typeof answer> | undefined;
    const { openings } = openingAuthority({
      ...config,
      request: (req) => {
        calls.push(req.method + " " + req.url);
        original ??= answer(req, { ...decision, verdict: "security" });
        if (calls.length === 3) return Promise.resolve(Response.json(original));
        const ambiguous = JSON.stringify(answer(req)).replace(
          '"verdict":',
          '"verd\\u0069ct":"security","verdict":',
        );
        return Promise.resolve(
          new Response(ambiguous, {
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });
    for (let i = 0; i < 2; i++) {
      check((await reviewOpenings(q, openings, signal)).held === 1);
      check(!q.get(issue) && !q.outbox.pending().length);
    }
    check((await reviewOpenings(q, openings, signal)).isolated === 1);
    check(
      calls.length === 3 &&
        calls.slice(1).every((v) => v === calls[0].replace("POST", "GET")),
    );
    check(q.get(issue)?.hold === "security");
  } finally {
    q.close();
  }
});
Deno.test("登録済み台帳の単独巡回は手動確認を飛ばし、再起動・停止を挟んで元の照合だけを実施する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/queue";
  initializeReceiver(path, 7);
  const q = openReceiver(path, 7);
  const calls: string[] = [];
  let receipt: ReturnType<typeof answer> | undefined;
  const visit = async () => {
    const stop = new AbortController();
    let result = "";
    await watchQueue(
      ["openings", path, "1000", origin, authority, "1500", "1"],
      stop.signal,
      (state) => {
        result = state;
        stop.abort();
      },
      manual,
      (req: Request) => {
        calls.push(req.method + " " + req.url);
        if (req.method === "POST") {
          receipt = answer(req, { ...decision, verdict: "unknown" });
          return Promise.reject(Error("lost"));
        }
        return Promise.resolve(Response.json(receipt));
      },
      7,
    );
    return result;
  };
  try {
    for (const n of [1, 2, 3, 4, 5, 90]) deferOpening(q, n);
    receive(q);
    check(
      await visit() === "waiting" && calls.length === 1 &&
        q.progress.read("openings")?.position === issue,
    );
    check(q.requestMode("paused"));
    check(await visit() === "waiting" && calls.length === 1);
    check(q.requestMode("running"));
    check(
      await visit() === "waiting" &&
        q.progress.read("openings")?.position === 0,
    );
    check(
      await visit() === "waiting" &&
        calls.join() === calls[0] + "," + calls[0].replace("POST", "GET"),
    );
    check(q.github.manualIntakeCount() === 7);
    for (let i = 0; i < 2; i++) {
      check(
        await visit() === "waiting" &&
          q.progress.read("openings")?.position === 0,
      );
    }
    check(
      calls.join() === calls[0] + "," + calls[0].replace("POST", "GET") &&
        !q.outbox.pending().length && !q.get(issue),
    );
  } finally {
    q.close();
    Deno.removeSync(path);
    Deno.removeSync(dir);
  }
});
