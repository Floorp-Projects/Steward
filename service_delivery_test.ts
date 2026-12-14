import { monitorServices } from "./service_monitor.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import type { Creation, ThreadAuthority } from "./discord_creation.ts";
import { DatabaseSync } from "node:sqlite";
import { dashboardApi } from "./dashboard.ts";
import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { opened } from "./demo.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { receiver } from "./github.ts";
import { startVerified } from "./github_scheduling.ts";
import {
  previewPublication,
  type Publication,
  type PublicationTarget,
} from "./github_pull_request.ts";
import { askReporter } from "./issue_events.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { Queue, REPO } from "./queue.ts";
import { deliverServices, type Services } from "./service_delivery.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import {
  type InvestigationApproval,
  previewInvestigation,
} from "./tracking.ts";
import { DiscordFixture, target, TrackingFixture } from "./testing/services.ts";
import { MockGVisor, Worker } from "./worker.ts";

const { issue } = target;
const updatedAt = "2026-12-10T12:00:00Z", sha = "a".repeat(40);
const api = "https://api.github.com/repos/" + REPO;
const state = {
  number: issue,
  state: "open",
  assignees: [],
  user: { type: "User" },
  repository_url: api,
  updated_at: updatedAt,
};
const bot = { id: 8, type: "Bot" };
const signal = new AbortController().signal;
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw Error("Expected " + expected + " got " + actual);
  }
}
async function signedDelivery() {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const body = new TextEncoder().encode(
    JSON.stringify({ ...opened(issue), installation: { id: 7 }, issue: state }),
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
    .toHex();
  return (q: Queue, delivery = "synthetic-08") =>
    receiver(q, key, 7)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-event": "issues",
          "x-github-delivery": delivery,
          "x-hub-signature-256": "sha256=" + sig,
        },
      }),
    );
}
async function start(
  q: Queue,
  deliver?: Awaited<ReturnType<typeof signedDelivery>>,
) {
  const result = await (deliver ?? await signedDelivery())(q);
  eq(result.status, 202);
  eq(q.github.approvedVersion(issue), null);
  eq(
    q.github.confirm(issue, q.github.get(issue)!.revision, "normal", {
      issue,
      updatedAt,
      state: "open",
      assigned: false,
      author: "User",
    }),
    "queued",
  );
  eq(q.github.approvedVersion(issue), updatedAt);
  const worker = new Worker(q, new MockGVisor());
  const result2 = await startVerified(q, worker, {
    quotaAvailable: () => true,
    signal,
    request: () => Promise.resolve(Response.json(state)),
  });
  if (result2.state !== "started") throw Error("Expected start");
  return { job: result2.job, worker };
}
function config(
  q: Queue,
  ledger: TrackingLedger,
  store: DiscordDeliveryStore,
  cloud: TrackingFixture,
  discord: DiscordFixture,
  reviews: ReadonlyMap<number, InvestigationApproval>,
): Services {
  return {
    tracking: {
      ...cloud.options(q),
      reviewedInvestigation: (id) => reviews.get(id) ?? null,
      ledger,
      spaceKey: "DEMO",
      stages: {
        queued: "受付",
        working: "作業中",
        qa: "確認中",
        reporter: "回答待ち",
      },
    },
    discord: {
      store,
      reviewed: () => discord.destination,
      request: (r) => discord.request(r),
    },
  };
}

Deno.test("受入01・08（合成）再配達と署名受付・着手照合から相互参照・既存スレッド・PRまで、各応答喪失時は再起動後も一度だけ", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const cloud = new TrackingFixture(issue, "https://synthetic.atlassian.net"),
    discord = new DiscordFixture();
  const open = () => {
    const q = new Queue(path),
      db = new DatabaseSync(path),
      ledger = new TrackingLedger(path);
    const store = new DiscordDeliveryStore(db);
    return {
      q,
      store,
      ledger,
      close: () => {
        db.close();
        ledger.close();
        q.close();
      },
    };
  };
  let db = open();
  let approved: Publication | null = null;
  let pull: object | undefined, writes = 0;
  let branchWrites = 0, visible = false, wrong = true;
  let sent: import("./github_branch.ts").BranchIntent | undefined;
  const reviews = new Map<number, InvestigationApproval>();
  const services = (): Services => ({
    ...config(db.q, db.ledger, db.store, cloud, discord, reviews),
    github: {
      botId: bot.id,
      drafts: {
        reviewed: () => approved,
        branches: {
          guarantee: "atomic-fast-forward",
          approval: () =>
            approved && ({
              digest: approved.approvedDigest,
              baseSha: "b".repeat(40),
              sha: wrong ? "c".repeat(40) : sha,
              botId: bot.id,
            }),
          publishIfUnchanged(intent) {
            branchWrites++;
            sent = intent;
            throw Error("Lost branch response");
          },
          lookup: () => Promise.resolve(visible ? sent! : null),
        },
      },
      request: async (r) => {
        eq(r.headers.has("authorization"), false);
        if (r.url === api + "/issues/" + issue) return Response.json(state);
        const head = "steward/" + issue;
        if (r.url === api + "/git/ref/heads/" + head) {
          return Response.json({
            ref: "refs/heads/" + head,
            object: { type: "commit", sha },
          });
        }
        if (r.url.startsWith(api + "/pulls?")) {
          return Response.json(
            pull ? [{ number: 42 }] : [],
          );
        }
        if (r.url === api + "/pulls/42" && pull) return Response.json(pull);
        if (r.method === "POST" && r.url === api + "/pulls") {
          writes++;
          const body = await r.json();
          const repo = { full_name: REPO };
          pull = {
            ...body,
            number: 42,
            state: "open",
            merged: false,
            user: bot,
            html_url: "https://github.com/" + REPO + "/pull/42",
            head: { ref: body.head, sha, repo },
            base: { ref: body.base, repo },
          };
          throw Error("Synthetic reply lost");
        }
        throw Error("Unexpected operation");
      },
    },
  });
  const pass = () => deliverServices(db.q, services(), signal);
  const restart = () => {
    db.close();
    db = open();
  };
  try {
    const { q, store } = db;
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    const deliver = await signedDelivery();
    const { worker, job } = await start(q, deliver);
    const replay = async () => {
      const snapshot = () =>
        JSON.stringify([
          db.q.list(),
          db.q.github.get(issue),
          db.q.outbox.pending(),
          db.store.threads.get(issue),
        ]);
      const before = snapshot();
      eq((await deliver(db.q)).status, 204);
      eq((await deliver(db.q, "synthetic-01-retry")).status, 204);
      eq(db.q.list().length, 1);
      eq(snapshot(), before);
      eq(db.store.threads.get(issue)?.thread, target.thread);
    };
    eq(
      recordBaseline(q, job, {
        os: "Windows",
        version: "1.2",
        actual: "消失",
        expected: "維持",
        steps: ["再起動"],
        impact: "internal",
        before: "消失",
        criteria: ["維持"],
        reproduced: true,
      }),
      true,
    );
    eq(
      recordProposal(q, job, {
        sha,
        cause: "復元漏れ",
        fix: "復元",
        after: "維持",
        regression: "タブ",
        risks: "他 OS",
        approaches: [{
          plan: "internal",
          reason: "internal",
          accepted: true,
          decidedBy: "internal",
        }],
      }),
      true,
    );
    eq(submitProposal(q, worker, job, "branch"), true);
    const op = q.outbox.pending().find((o) => o.target === "github")!;
    const doc: PublicationTarget = {
      repo: REPO,
      issue,
      sha,
      base: "main",
      issueUpdatedAt: updatedAt,
      previousReceipt: null,
      publicLinks: {
        approved: true,
        site: "synthetic",
        jira: "DEMO-1",
        space: "DEMO",
        page: 25,
      },
    };
    const approve = async (d: PublicationTarget) => {
      approved = {
        ...d,
        approvedDigest: (await previewPublication(op, d)).digest,
      };
    };
    await approve(doc);
    cloud.lose = true;
    await pass();
    eq(q.outbox.pending().filter((o) => o.uncertain).length, 2);
    eq(
      q.outbox.pending().filter((o) =>
        o.target === "discord" || o.target === "github"
      ).every((o) => o.tries === 0),
      true,
    );
    eq(writes, 0);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    restart();
    await replay();
    cloud.lose = false;
    discord.loseReply = true;
    approved = null;
    await pass();
    eq(discord.posts.length, 1);
    eq(writes, 0);
    const pendingRecords = db.q.outbox.pending().filter((o) =>
      o.target === "confluence" &&
      ["baseline", "proposal"].includes(o.event)
    );
    eq(pendingRecords.length, 2);
    const counts = async (access: boolean, branchChecks = 0) => {
      const api = dashboardApi({
        origin: "https://dashboard.invalid",
        queue: db.q,
        worker: new Worker(db.q, new MockGVisor()),
        identify: () => ({ id: "operator", grants: ["view"] }),
        tracking: { ...services().tracking!, canView: () => access },
      });
      const response = await api(new Request("https://dashboard.invalid/api"));
      const data = await response.json();
      eq(JSON.stringify(data).includes("internal"), false);
      eq(data.branchChecks, branchChecks);
      eq(JSON.stringify(data).includes("Floorp/branch/"), false);
      return data.investigations;
    };
    eq((await counts(true)).waiting, 2);
    eq((await counts(false)).waiting, 0);
    const reviewer = "synthetic-editor";
    reviews.set(pendingRecords[0].id, { reviewer, approvedDigest: "old" });
    eq((await counts(true)).mismatch, 1);
    for (const record of pendingRecords) {
      eq(record.tries, 0);
      const preview = previewInvestigation(
        record,
        services().tracking!.site,
        reviewer,
      );
      eq(preview.coverage, "record");
      reviews.set(record.id, { reviewer, approvedDigest: preview.digest });
    }
    eq((await counts(true)).waiting, 0);
    eq((await counts(true)).mismatch, 0);
    restart();
    await replay();
    discord.loseReply = false;
    await pass();
    eq(cloud.pageIds.length, 1);
    eq(cloud.tasks.length, 1);
    eq(discord.posts.length, 3);
    eq(cloud.page.includes(reviewer), true);
    for (const record of pendingRecords) {
      eq(
        !!db.ledger.investigation(
          "Floorp/confluence/" + issue + "/" + record.id,
        ),
        true,
      );
    }
    eq(cloud.page.includes("/browse/DEMO-1"), true);
    eq(JSON.stringify(cloud.comments).includes("pageId=25"), true);
    for (
      const wrong of [{ site: "different" }, { space: "WRONG" }, {
        jira: "DEMO-2",
      }, { page: 26 }]
    ) {
      await approve({ ...doc, publicLinks: { ...doc.publicLinks!, ...wrong } });
      await pass();
      eq(writes, 0);
      eq(db.q.outbox.pending().find((o) => o.id === op.id)?.tries, 0);
    }
    await approve(doc);
    await pass();
    eq(branchWrites, 0);
    wrong = false;
    await Promise.all([pass(), pass()]);
    eq(branchWrites, 1);
    eq(sent?.expected, null);
    eq(sent?.head, "steward/" + issue);
    eq(sent?.sha, sha);
    await counts(true, 1);
    eq(writes, 0);
    restart();
    const disabled = services();
    delete disabled.github!.drafts!.branches;
    await deliverServices(db.q, disabled, signal);
    await pass();
    eq(db.q.outbox.pending("github")[0].tries, 0);
    eq(writes, 0);
    visible = true;
    const saved = approved;
    approved = null;
    await pass();
    eq(writes, 0);
    approved = saved;
    await counts(true);
    await pass();
    eq(branchWrites, 1);
    eq(writes, 1);
    eq(db.q.outbox.pending().length, 1);
    eq(db.q.outbox.pending()[0].uncertain, true);
    eq(JSON.stringify(pull).includes("internal"), false);
    eq(JSON.stringify(pull).includes("/wiki/spaces/DEMO/pages/25"), true);
    restart();
    approved = null;
    const reconciliation = services();
    delete reconciliation.github!.drafts;
    await deliverServices(db.q, reconciliation, signal);
    eq(db.q.outbox.pending().length, 0);
    await pass();
    const beforeWrites = cloud.writes.length;
    restart();
    await replay();
    await pass();
    eq(db.q.outbox.pending().length, 0);
    eq(cloud.writes.length, beforeWrites);
    eq(cloud.tasks.length, 1);
    eq(cloud.pageIds.length, 1);
    eq(writes, 1);
    eq(discord.posts.length, 3);
    eq(
      db.store.threads.get(issue)?.replies.filter((r) => r.state === "pending")
        .length,
      2,
    );
  } finally {
    db.close();
    Deno.removeSync(path);
  }
});

Deno.test("報告者への質問は有効化した経路だけが扱い、停止・再開をまたいだ確認では送らない", async () => {
  const q = new Queue();
  try {
    const { job, worker } = await start(q);
    eq(askReporter(worker, job, "save", "ja", "version"), true);
    let posts = 0, fresh = false;
    let saved: unknown;
    const github = {
      botId: bot.id,
      questions: false,
      request: async (req: Request) => {
        if (req.url === api + "/issues/" + issue) {
          if (!fresh) {
            q.requestMode("emergency");
            q.requestMode("running");
          }
          return Response.json(state);
        }
        if (req.method === "POST") {
          posts++;
          saved = {
            user: bot,
            id: 98,
            issue_url: api + "/issues/" + issue,
            created_at: updatedAt,
            body: (await req.json()).body,
          };
          return Response.json(saved, { status: 201 });
        }
        return Response.json(saved);
      },
    };
    await deliverServices(q, { github }, signal);
    eq(q.outbox.pending().every((o) => o.tries === 0), true);
    github.questions = true;
    await deliverServices(q, { github }, signal);
    eq(posts, 0);
    fresh = true;
    await deliverServices(q, { github }, signal);
    eq(posts, 1);
    eq(q.outbox.pending().some((o) => o.target === "github"), false);
  } finally {
    q.close();
  }
});
Deno.test("受入01 新規スレッド作成直後の応答消失と再起動、再配達、切り戻しをまたいで一度だけ作成", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const open = () => {
    const q = new Queue(path),
      db = new DatabaseSync(path),
      store = new DiscordDeliveryStore(db);
    return {
      q,
      store,
      close() {
        db.close();
        q.close();
      },
    };
  };
  const inspect = async () => {
    const copy = { path, digest: snapshotDigest(path) };
    return await inspectDiscord(copy, copy);
  };
  let local = open();
  const deliver = await signedDelivery(), remote = new DiscordFixture();
  let saved: Creation | undefined, writes = 0, visible = false;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        visible && saved
          ? { ...saved, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      ),
    createOnce: (p) => {
      saved = p;
      writes++;
      throw Error("lost");
    },
  };
  const run = () =>
    local.store.creations.provision(local.q, issue, authority, signal);
  const pass = () =>
    deliverServices(
      local.q,
      {
        discord: {
          store: local.store,
          reviewed: () => local.store.creations.target(issue),
          request: (r) => remote.request(r),
        },
      },
      signal,
      "discord",
    );
  try {
    await start(local.q, deliver);
    eq(await run(), "uncertain");
    eq(local.store.waiting(), true);
    eq(local.store.threads.import(data.legacy, data.candidate).ok, false);
    await pass();
    eq(remote.calls.length, 0);
    local.close();
    eq((await inspect())?.creations.pending, 1);
    local = open();
    eq((await deliver(local.q, "fresh-delivery")).status, 204);
    eq(await run(), "uncertain");
    eq(writes, 1);
    visible = true;
    eq(await run(), "ready");
    eq(local.store.waiting(), false);
    eq(local.store.creations.target(issue)?.threadId, target.threadId);
    await pass();
    await pass();
    eq(remote.posts.length, 2);
    eq(local.store.threads.switchOwner(issue, "steward", 1), true);
    eq(await run(), "held");
    eq(local.store.creations.target(issue), null);
    eq(local.store.threads.switchOwner(issue, "legacy", 2), true);
    eq(local.store.creations.target(issue)?.generation, 3);
    local.close();
    eq((await inspect())?.creations.confirmed, 1);
    local = open();
    eq(await run(), "ready");
    await pass();
    eq(remote.posts.length, 2);
    eq(writes, 1);
  } finally {
    local.close();
    Deno.removeSync(path);
  }
});
Deno.test("新規スレッドは未確定の間は読み取りだけを許し、失効と未作成の確証を得た後だけ次の試行に進む", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  const attempts: Creation[] = [];
  let proof: "available" | "created" | "fenced" = "available";
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        proof === "created"
          ? { ...p, state: "created", threadId: target.threadId }
          : { ...p, state: proof },
      ),
    createOnce: (p) => {
      attempts.push(p);
      if (attempts.length === 2) proof = "created";
      return Promise.resolve();
    },
  };
  const run = () => store.creations.provision(q, issue, authority, signal);
  try {
    eq(await run(), "held");
    await start(q);
    eq(await run(), "uncertain");
    eq(await run(), "uncertain");
    eq(attempts.length, 1);
    proof = "fenced";
    eq(await run(), "fenced");
    eq(attempts.length, 1);
    proof = "available";
    eq(await run(), "ready");
    eq(attempts.length, 2);
    eq(attempts[0].key, attempts[1].key);
    eq(attempts[0].attempt !== attempts[1].attempt, true);
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("新規スレッドの予約は競合する2接続で共有し、旧受領・別Bot・別宛先・同一ID・停止後の応答を採用しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(), a = new DatabaseSync(path), b = new DatabaseSync(path);
  const first = new DiscordDeliveryStore(a),
    second = new DiscordDeliveryStore(b);
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 2000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) => Promise.resolve({ ...p, state: "available" }),
    createOnce: (p) => {
      calls++;
      eq(Object.isFrozen(p), true);
      return gate.promise;
    },
  };
  const run = (store = second) =>
    store.creations.provision(q, issue, authority, signal);
  try {
    await start(q);
    const pending = run(first);
    eq(await run(), "held");
    eq(calls, 1);
    eq(second.waiting(), true);
    eq(second.threads.import(data.legacy, data.candidate).ok, false);
    gate.resolve();
    eq(await pending, "uncertain");
    for (
      const patch of [
        { accountId: "2" },
        { guildId: "9" },
        { channelId: "8" },
        { threadId: target.channelId },
        { threadId: "18446744073709551616" },
        { attempt: "previous" },
        { intakeRevision: 2 },
        { key: "other" },
        { version: "other" },
        { thread: "thread-2" },
      ]
    ) {
      authority.inspect = (p) =>
        Promise.resolve({
          ...p,
          state: "created",
          threadId: target.threadId,
          ...patch,
        });
      eq(await run(), "uncertain");
      eq(first.creations.target(issue), null);
    }
    authority.inspect = (p) => {
      q.requestMode("emergency");
      return Promise.resolve({
        ...p,
        state: "created",
        threadId: target.threadId,
      });
    };
    eq(await run(), "uncertain");
    eq(await run(), "held");
    eq(first.waiting(), true);
    eq(calls, 1);
  } finally {
    gate.resolve();
    q.close();
    a.close();
    b.close();
    Deno.removeSync(path);
  }
});
Deno.test("受入01 常駐監視で新規案件を受け付け、作成中断と再起動後の再通知でも Jira・調査ページ・新規スレッド各1件", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const deliver = await signedDelivery();
  const cloud = new TrackingFixture(issue, "https://synthetic.atlassian.net"),
    remote = new DiscordFixture();
  let created: Creation | undefined, writes = 0;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1500,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        created
          ? { ...created, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      ),
    createOnce: (p) => {
      writes++;
      created = p;
      throw Error("Lost receipt");
    },
  };
  async function cycle(first: boolean) {
    const q = new Queue(path),
      db = new DatabaseSync(path),
      store = new DiscordDeliveryStore(db),
      ledger = new TrackingLedger(path);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 5000);
    try {
      if (first) await start(q, deliver);
      else eq((await deliver(q, "retry-01")).status, 204);
      const services = config(q, ledger, store, cloud, remote, new Map());
      services.discord!.reviewed = () => store.creations.target(issue);
      let done = false;
      await monitorServices(
        q,
        {
          discordThreads: { config: authority, intervalMs: 10 },
          delivery: { intervalMs: 10, config: services },
        },
        stop.signal,
        ({ service, state }) => {
          if (
            first
              ? service === "discordThreads" && state === "unconfirmed"
              : cloud.tasks.length > 0 && cloud.pageIds.length > 0 &&
                remote.posts.length >= 2 && !q.outbox.pending("discord").length
          ) {
            done = true;
            stop.abort();
          }
        },
      );
      eq(done, true);
      eq(q.list().length, 1);
      eq(writes, 1);
      if (first) {
        eq(q.progress.read("discordThreads")?.position, issue);
        eq(remote.calls.length, 0);
      } else {
        await deliverServices(q, services, signal);
        eq(cloud.tasks.length, 1);
        eq(cloud.pageIds.length, 1);
        eq(remote.posts.length, 2);
        eq(store.creations.target(issue)?.threadId, target.threadId);
        eq(store.threads.get(issue)?.owner, "steward");
      }
    } finally {
      clearTimeout(timer);
      ledger.close();
      db.close();
      q.close();
    }
  }
  try {
    await cycle(true);
    await cycle(false);
  } finally {
    Deno.removeSync(path);
  }
});
Deno.test("新規スレッド作成中に緊急停止したら追加照会せず監視に未確認を残す", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  let reads = 0, writes = 0;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) => {
      reads++;
      return Promise.resolve({ ...p, state: "available" });
    },
    createOnce: () => {
      writes++;
      q.requestMode("emergency");
      return Promise.resolve();
    },
  };
  try {
    await start(q);
    eq(
      await store.creations.provision(q, issue, authority, signal),
      "uncertain",
    );
    eq(reads, 1);
    eq(writes, 1);
    for (const enabled of [false, true]) {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 2000);
      try {
        await monitorServices(
          q,
          {
            discordThreads: enabled
              ? { config: authority, intervalMs: 200 }
              : undefined,
            delivery: {
              intervalMs: 200,
              config: {
                discord: {
                  store,
                  reviewed: () => null,
                  request: () => {
                    writes++;
                    throw Error("Unexpected post");
                  },
                },
              },
            },
          },
          stop.signal,
          ({ service }) => {
            if (service === "delivery") stop.abort();
          },
        );
        const row = q.observations.report()?.find((r) =>
          r.key === "discordThreads"
        );
        eq(row && "result" in row ? row.result : null, "unconfirmed");
        eq(reads, 1);
        eq(writes, 1);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("新規スレッドの照合は同秒の編集でも再承認が必要。期限後に届いた作成結果は旧宛先を維持して再取得", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  let reads = 0, writes = 0, revision = 1, channelId = target.channelId;
  let saved: Creation | undefined;
  const delay = Promise.withResolvers<void>();
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 100,
    approved: () => ({
      ...target,
      version: updatedAt,
      intakeRevision: revision,
      channelId,
    }),
    inspect: (p) => {
      reads++;
      return Promise.resolve(
        saved
          ? { ...saved, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      );
    },
    createOnce: async (p) => {
      writes++;
      await delay.promise;
      saved = p;
    },
  };
  const run = () => store.creations.provision(q, issue, authority, signal);
  const current = {
    issue,
    updatedAt,
    state: "open" as const,
    assigned: false,
    author: "User" as const,
  };
  try {
    eq((await (await signedDelivery())(q)).status, 202);
    eq(q.github.confirm(issue, 1, "normal", current), "queued");
    eq(await run(), "uncertain");
    delay.resolve();
    await delay.promise;
    eq(store.creations.target(issue), null);
    eq(
      q.github.observe({
        ...current,
        action: "edited",
        delivery: "same-second",
      }),
      true,
    );
    eq(q.github.get(issue)?.revision, 2);
    await run();
    eq(reads, 1);
    q.github.confirm(issue, 2, "normal", current);
    eq(q.github.approvedVersion(issue), updatedAt);
    await run();
    eq(reads, 1);
    revision = 2;
    channelId = "98";
    eq(await run(), "held");
    eq(reads, 1);
    channelId = target.channelId;
    eq(await run(), "ready");
    eq(reads, 2);
    eq(writes, 1);
  } finally {
    delay.resolve();
    q.close();
    db.close();
  }
});
