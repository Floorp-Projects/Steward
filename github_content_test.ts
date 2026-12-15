import { DatabaseSync } from "node:sqlite";
import { reviewIntake } from "./review_intake.ts";
import { opened } from "./demo.ts";
import { KnowledgeLedger } from "./knowledge_delivery.ts";
import { KnowledgeFixture } from "./testing/knowledge.ts";
import { type OpeningDecision, reviewOpenings } from "./github_openings.ts";
import { Queue, REPO } from "./queue.ts";
import { importBacklogPage, startVerified } from "./github_scheduling.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { deliverServices } from "./service_delivery.ts";
import { TrackingFixture } from "./testing/services.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { snapshot } from "./controls.ts";

const issue = 88, updatedAt = "2026-10-01T00:00:00Z", authority = "approved";
const approved: OpeningDecision = {
  issue,
  repo: REPO,
  updatedAt,
  authority,
  contentDigest: "sha256:" + "a".repeat(64),
  record: 12,
  assigned: false,
  revision: 1,
  verdict: "normal",
  author: "User",
  state: "open",
};
const changed: OpeningDecision = {
  ...approved,
  contentDigest: "sha256:" + "b".repeat(64),
};
const signal = new AbortController().signal;
const request = () =>
  Promise.resolve(
    Response.json({
      number: issue,
      repository_url: "https://api.github.com/repos/" + REPO,
      state: "open",
      assignees: [],
      user: { type: "User" },
      updated_at: updatedAt,
    }),
  );
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + " got " + a);
}
async function classify(q: Queue) {
  q.github.observe({
    issue,
    updatedAt,
    assigned: false,
    state: "open",
    delivery: "new",
    action: "opened",
  });
  const result = await reviewOpenings(q, {
    authority,
    request,
    limit: 10,
    timeoutMs: 500,
    classify: () => Promise.resolve(approved),
  }, signal);
  eq(result.queued, 1);
  const proof = q.openingProof(issue);
  if (proof?.source !== "automatic") throw Error("Expected automatic proof");
  eq(proof.record, 12);
}
const options = { request, signal, quotaAvailable: () => true };
Deno.test("別案件の追記でも既掲載の自動受付が同秒編集されていれば、原文の再掲を保留する", async () => {
  const q = new Queue(),
    ledger = new KnowledgeLedger(":memory:"),
    wiki = new KnowledgeFixture();
  try {
    await classify(q);
    const knowledge = { ...wiki.options(), ledger };
    const pending = () =>
      q.outbox.pending().filter((o) => o.event === "knowledge");
    eq(q.note(issue, "tabs", "verified", "doc/1", "actor", "summary"), true);
    await wiki.review(pending()[0]);
    await deliverServices(q, {
      knowledge,
      readOpening: () => Promise.resolve(approved),
    }, signal);
    eq(wiki.writes.length, 1);
    q.receive(opened(89));
    eq(q.note(89, "tabs", "approved", "doc/2", "actor", "summary"), true);
    await wiki.review(pending()[0]);
    await deliverServices(q, { knowledge }, signal);
    eq(wiki.writes.length, 1);
    eq(pending()[0].tries, 0);
    let calls = 0;
    await deliverServices(q, {
      knowledge,
      readOpening: (n) => {
        eq(n, issue);
        return Promise.resolve(++calls === 1 ? approved : changed);
      },
    }, signal);
    eq(calls, 2);
    eq(wiki.writes.length, 1);
    eq(pending()[0].tries, 0);
    eq(!!q.github.get(issue), true);
  } finally {
    ledger.close();
    q.close();
  }
});
Deno.test("自動受付の着手直前は独立した内容確認が必要。同秒編集・保留・担当変更や別の分類を拒否", async () => {
  for (
    const value of [
      null,
      changed,
      { ...approved, assigned: true },
      { ...approved, verdict: "security" as const },
      { ...approved, authority: "changed" },
      { ...approved, record: 13 },
      approved,
    ]
  ) {
    const q = new Queue(), host = new MockGVisor();
    try {
      await classify(q);
      const result = await startVerified(q, new Worker(q, host), {
        ...options,
        readOpening: () => Promise.resolve(value),
      });
      eq(result.state, value === approved ? "started" : "held");
      eq(q.get(issue)?.attempt, value === approved ? 1 : 0);
      eq(!!host.active, value === approved);
      if (value !== approved) {
        eq(snapshot(q, { id: "operator", grants: ["view"] }).jobs.length, 0);
      }
    } finally {
      q.close();
    }
  }
});
Deno.test("自動受付の再起動後に照合元が不在でも無条件の作業・配信に戻らず、送信予算を保持", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const ledger = new TrackingLedger(":memory:");
  try {
    await classify(q);
    q.close();
    q = new Queue(path);
    const cloud = new TrackingFixture();
    const tracking = { ...cloud.options(q), ledger, spaceKey: "DEMO" };
    await deliverServices(q, { tracking }, signal);
    eq(cloud.reads, 0);
    for (let i = 0; i < 4; i++) {
      await deliverServices(q, {
        tracking,
        readOpening: () => Promise.reject(Error("unavailable")),
      }, signal);
    }
    eq(cloud.writes.length, 0);
    eq(q.outbox.pending().every((o) => o.tries === 0 && !o.uncertain), true);
    await deliverServices(q, {
      tracking,
      readOpening: () => Promise.resolve(approved),
    }, signal);
    eq(cloud.writes.length, 2);
    eq(
      (await startVerified(q, new Worker(q, new MockGVisor()), options)).state,
      "held",
    );
  } finally {
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("送信準備中に判定が変われば同秒でも書き込まず、作業中の世代も停止対象にする", async () => {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  try {
    await classify(q);
    const worker = new Worker(q, new MockGVisor());
    const result = await startVerified(q, worker, {
      ...options,
      readOpening: () => Promise.resolve(approved),
    });
    if (result.state !== "started") throw Error("Expected start");
    const cloud = new TrackingFixture();
    let reads = 0;
    await deliverServices(q, {
      tracking: { ...cloud.options(q), ledger, spaceKey: "DEMO" },
      readOpening: () => {
        reads++;
        return Promise.resolve(cloud.reads ? changed : approved);
      },
    }, signal);
    eq(reads, 2);
    eq(cloud.writes.length, 0);
    eq(q.outbox.pending().every((o) => o.tries === 0), true);
    eq(!!q.stopPlan(result.job), true);
    eq(worker.recover(issue + "/1"), true);
    eq(q.get(issue)?.hold, "github-check");
    eq(q.github.get(issue)?.revision, 2);
  } finally {
    ledger.close();
    q.close();
  }
});
Deno.test("初回掲載後の応答喪失は確認元の停止中でも照合だけを許可", async () => {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  try {
    await classify(q);
    const cloud = new TrackingFixture();
    const tracking = { ...cloud.options(q), ledger, spaceKey: "DEMO" };
    cloud.lose = true;
    await deliverServices(q, {
      tracking,
      readOpening: () => Promise.resolve(approved),
    }, signal);
    eq(q.outbox.pending().some((o) => o.uncertain), true);
    const writes = cloud.writes.length;
    cloud.lose = false;
    await deliverServices(q, { tracking }, signal);
    eq(cloud.writes.length, writes);
    eq(q.outbox.pending().some((o) => o.uncertain), false);
  } finally {
    ledger.close();
    q.close();
  }
});
const manual = (body = "local-only-report", patch: object = {}) => () =>
  Promise.resolve(Response.json({
    number: issue,
    state: "open",
    repository_url: "https://api.github.com/repos/" + REPO,
    updated_at: updatedAt,
    user: { id: 55, type: "User" },
    assignees: [],
    title: "local-only-title",
    body,
    ...patch,
  }));
async function approve(q: Queue, read = manual()) {
  const result = await reviewIntake(q, ["inspect", String(issue)], read);
  if (!result.ok || !("ref" in result)) {
    throw Error("Expected manual reference");
  }
  eq((await reviewIntake(q, ["accept", result.ref], read)).ok, true);
  eq(q.openingProof(issue)?.source, "manual");
}
const notice = {
  issue,
  updatedAt,
  assigned: false,
  state: "open",
  action: "opened",
  delivery: "new",
} as const;

Deno.test("一覧の同秒編集と照合不能を検出し、手動承認した原文だけを照合する", async () => {
  for (
    const patch of [
      { body: "local-only-change" },
      { title: "local-only-edited" },
      { user: { id: 99, type: "User" } },
      { user: null },
      { body: undefined },
    ]
  ) {
    const q = new Queue();
    try {
      q.github.observe(notice);
      await approve(q);
      const page = (overrides: object) =>
        importBacklogPage(q, 1, {
          signal,
          request: async () =>
            Response.json([
              await (await manual(undefined, overrides)()).json(),
            ]),
        });
      eq((await page({})).held, 0);
      eq((await page({ updated_at: "2026-10-01T00:00:01Z" })).held, 0);
      eq(
        (await page({ ...patch, updated_at: "2026-09-30T23:59:59Z" })).held,
        0,
      );
      eq(q.claimCandidate()?.issue, issue);
      eq((await page(patch)).held, 1);
      eq(q.claimCandidate(), null);
      eq(q.github.get(issue)?.revision, 2);
      eq(q.github.restricted(issue), true);
      eq(q.openingProof(issue), undefined);
      eq((await page(patch)).held, 0);
      eq(q.github.get(issue)?.revision, 2);
      eq(JSON.stringify(q.history()).includes("local-only"), false);
    } finally {
      q.close();
    }
  }
});

Deno.test("一覧の手動照合値を自動分類元の別形式の記録と混同しない", async () => {
  const q = new Queue();
  try {
    await classify(q);
    const result = await importBacklogPage(q, 1, {
      signal,
      request: async () => Response.json([await (await manual()()).json()]),
    });
    eq(result.held, 0);
    eq(q.openingProof(issue)?.source, "automatic");
    eq(q.claimCandidate()?.issue, issue);
  } finally {
    q.close();
  }
});

Deno.test("手動承認の再起動後は同秒編集を保留し、再承認した版で一度だけ照合して着手", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.github.observe(notice);
    await approve(q);
    q.close();
    if (
      new TextDecoder().decode(Deno.readFileSync(path)).includes("local-only-")
    ) throw Error("Report persisted");
    q = new Queue(path);
    const w = new Worker(q, new MockGVisor());
    eq(
      (await startVerified(q, w, { ...options, request: manual("edited") }))
        .state,
      "held",
    );
    eq(q.github.get(issue)?.revision, 2);
    await approve(q, manual("edited"));
    let count = 0;
    eq(
      (await startVerified(q, w, {
        ...options,
        request: () => {
          count++;
          return manual("edited")();
        },
      })).state,
      "started",
    );
    eq(count, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("手動承認は自動判定で代用せず、準備後の変更で書込みを止める", async () => {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  try {
    q.github.observe(notice);
    await approve(q);
    const cloud = new TrackingFixture(),
      tracking = { ...cloud.options(q), ledger, spaceKey: "DEMO" };
    for (
      const readOpening of [undefined, () => Promise.resolve(approved), {
        manual: () => Promise.reject(Error("offline")),
      }]
    ) {
      await deliverServices(q, { tracking, readOpening }, signal);
      eq(cloud.reads, 0);
      eq(cloud.writes.length, 0);
      eq(q.github.get(issue), undefined);
    }
    await deliverServices(q, {
      tracking,
      readOpening: {
        manual: () => cloud.reads ? manual("edited")() : manual()(),
      },
    }, signal);
    eq(cloud.writes.length, 0);
    eq(q.github.get(issue)?.revision, 2);
    eq(q.outbox.pending().every((o) => o.tries === 0), true);
  } finally {
    ledger.close();
    q.close();
  }
});
Deno.test("手動承認後の応答喪失は原本を取得できなくても受領照合だけ継続", async () => {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  try {
    q.github.observe(notice);
    await approve(q);
    const cloud = new TrackingFixture(),
      tracking = { ...cloud.options(q), ledger, spaceKey: "DEMO" };
    cloud.lose = true;
    await deliverServices(
      q,
      { tracking, readOpening: { manual: manual() } },
      signal,
    );
    eq(q.outbox.pending().some((o) => o.uncertain), true);
    const writes = cloud.writes.length;
    cloud.lose = false;
    await deliverServices(q, { tracking }, signal);
    eq(cloud.writes.length, writes);
    eq(q.outbox.pending().some((o) => o.uncertain), false);
  } finally {
    ledger.close();
    q.close();
  }
});
Deno.test("古い照合結果で新たな同秒承認を保留に戻さない", async () => {
  const q = new Queue();
  try {
    q.github.observe(notice);
    await approve(q);
    const previous = q.claimCandidate()!;
    q.github.observe({ ...notice, action: "edited", delivery: "updated" });
    await approve(q, manual("new"));
    eq(
      q.github.observe(
        { ...notice, action: "edited", delivery: "late" },
        previous.intakeRevision,
      ),
      false,
    );
    eq(q.claimCandidate(previous), null);
    eq(q.github.get(issue), undefined);
    eq(q.openingProof(issue)?.revision, 2);
  } finally {
    q.close();
  }
});
Deno.test("旧版の手動承認は初回起動で一度だけ保留。作業中は停止を予約し自動判定の根拠は維持", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    for (const n of [1, 2, 3]) {
      q.github.observe({ ...notice, issue: n, delivery: "issue-" + n });
      const result = q.github.confirm(n, 1, n === 3 ? "security" : "normal", {
        issue: n,
        updatedAt,
        state: "open",
        assigned: false,
        author: "User",
      });
      eq(result, n === 3 ? "security" : "queued");
    }
    await classify(q);
    const job = q.claim()!;
    eq(job.issue, 1);
    q.close();
    const old = new DatabaseSync(path);
    try {
      old.exec("DROP TABLE github_manual_reviews");
    } finally {
      old.close();
    }
    q = new Queue(path);
    eq(q.github.get(1)?.action, "legacy");
    eq(!!q.stopPlan(job), true);
    eq(q.get(2)?.hold, "github-check");
    eq(q.get(3)?.hold, "security");
    eq(q.github.get(3), undefined);
    eq(q.openingProof(issue)?.source, "automatic");
    eq(q.github.get(issue), undefined);
    q.close();
    q = new Queue(path);
    eq(q.github.get(1)?.revision, 2);
    eq(q.github.get(2)?.revision, 2);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("手動承認後に投稿者情報が欠けた案件は保留し、後続案件の着手を妨げない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  try {
    q.github.observe(notice);
    await approve(q);
    const second = issue + 1;
    q.github.observe({ ...notice, issue: second, delivery: "second" });
    const read = manual(undefined, { number: second });
    const seen = await reviewIntake(q, ["inspect", String(second)], read);
    if (!seen.ok || !("ref" in seen)) throw Error("Expected reference");
    eq((await reviewIntake(q, ["accept", seen.ref], read)).ok, true);
    eq(
      (await startVerified(q, worker, {
        ...options,
        request: manual(undefined, { user: null }),
      })).state,
      "held",
    );
    eq(q.github.get(issue)?.action, "preflight");
    eq(q.claimCandidate()?.issue, second);
    eq(
      (await startVerified(q, worker, { ...options, request: read })).state,
      "started",
    );
  } finally {
    q.close();
  }
});
