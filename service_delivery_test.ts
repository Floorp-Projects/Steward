import { floorpSite } from "./atlassian_route.ts";
import { githubBranchClient } from "./github_branch_client.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { DatabaseSync } from "node:sqlite";
import { dashboardApi } from "./dashboard.ts";
import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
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

import {
  api,
  config,
  eq,
  issue,
  signal,
  signedDelivery,
  start,
  state,
  updatedAt,
} from "./testing/signed_case.ts";
const bot = { id: 8, type: "Bot" };
const sha = "a".repeat(40);
Deno.test("受入01・08（合成）再配達と署名受付・着手照合から相互参照・既存スレッド・PRまで、各応答喪失時は再起動後も一度だけ", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const cloud = new TrackingFixture(issue, floorpSite),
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
  const origin = "https://branches.invalid";
  let writer = origin, lookups = 0;
  let sent: import("./github_branch.ts").BranchIntent | undefined;
  const reviews = new Map<number, InvestigationApproval>();
  const services = (): Services => ({
    ...config(db.q, db.ledger, db.store, cloud, discord, reviews),
    github: {
      botId: bot.id,
      drafts: {
        reviewed: () => approved,
        branches: githubBranchClient(writer, () =>
          approved && ({
            digest: approved.approvedDigest,
            baseSha: "b".repeat(40),
            sha: wrong ? "c".repeat(40) : sha,
            botId: bot.id,
          }), async (req) => {
          if (req.method === "POST") {
            branchWrites++;
            sent = (await req.json()).intent;
            throw Error("Lost branch response");
          }
          lookups++;
          if (!visible || !sent) return new Response(null, { status: 404 });
          return Response.json({
            nonce: req.headers.get("X-Steward-Nonce"),
            intent: sent,
            state: "published",
            tip: sent.sha,
          });
        }),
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
        site: "floorp-projects",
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
    // The page still exists, but the queue has lost the acknowledgement.
    const page = db.ledger.head("confluence", issue)!;
    const connection = new DatabaseSync(path);
    const replace = connection.prepare(
      "UPDATE operations SET receipt=? WHERE id=?",
    );
    try {
      const before = cloud.writes.length;
      eq(replace.run("detached", page.intent.serial).changes, 1);
      await deliverServices(db.q, services(), signal, "confluence");
      eq(cloud.writes.length, before);
      replace.run(page.result!.receipt, page.intent.serial);
      const interrupted = services();
      const send = interrupted.tracking!.send;
      let interruptedRead = false;
      interrupted.tracking!.send = async (req) => {
        const response = await send(req);
        if (req.method === "GET" && !interruptedRead) {
          interruptedRead = true;
          replace.run("detached", page.intent.serial);
        }
        return response;
      };
      await deliverServices(db.q, interrupted, signal, "confluence");
      eq(interruptedRead, true);
      eq(cloud.writes.length, before);
      for (const record of pendingRecords) {
        eq(db.q.outbox.pending().find((o) => o.id === record.id)?.tries, 0);
      }
    } finally {
      replace.run(page.result!.receipt, page.intent.serial);
      connection.close();
    }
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
    const withWithdrawnLink = async (service: "jira" | "confluence") => {
      const id = db.ledger.head(service, issue)!.intent.serial;
      const connection = new DatabaseSync(path);
      const set = connection.prepare(
        "UPDATE operations SET withdrawn=? WHERE id=? AND target=? AND receipt IS NOT NULL",
      );
      try {
        eq(set.run(1, id, service).changes, 1);
        await deliverServices(db.q, services(), signal, "github");
        eq(writes, 0);
        eq(db.q.outbox.pending("github")[0].tries, 0);
      } finally {
        set.run(0, id, service);
        connection.close();
      }
    };
    await withWithdrawnLink("jira");
    eq(branchWrites, 0);
    await withWithdrawnLink("confluence");
    eq(branchWrites, 0);
    await Promise.all([pass(), pass()]);
    eq(branchWrites, 1);
    eq(sent?.authority, origin);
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
    const previousLookups = lookups;
    writer = "https://alternate.invalid";
    await pass();
    eq(lookups, previousLookups);
    eq(writes, 0);
    await counts(true, 1);
    writer = origin;
    const saved = approved;
    approved = null;
    await pass();
    eq(writes, 0);
    approved = saved;
    await withWithdrawnLink("confluence");
    await withWithdrawnLink("jira");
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
    // A real draft at the expected URL cannot attest a different approval.
    const detached = new DatabaseSync(path);
    try {
      const original = detached.prepare(
        "SELECT intent FROM github_publication_writes WHERE operation=?",
      ).get(op.id)!.intent as string;
      detached.prepare(
        "UPDATE github_publication_writes SET intent=? WHERE operation=?",
      ).run(
        JSON.stringify({
          ...JSON.parse(original),
          approvedDigest: "sha256:" + "a".repeat(64),
        }),
        op.id,
      );
      await deliverServices(db.q, reconciliation, signal);
      eq(db.q.outbox.pending("github")[0]?.uncertain, true);
      eq(writes, 1);
      detached.prepare(
        "UPDATE github_publication_writes SET intent=? WHERE operation=?",
      ).run(original, op.id);
    } finally {
      detached.close();
    }
    restart();
    const restored = services();
    delete restored.github!.drafts;
    await deliverServices(db.q, restored, signal);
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
    const peer = new DatabaseSync(path);
    const inspect = () => {
      const copy = path + ".copy";
      eq(peer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
      Deno.copyFileSync(path, copy);
      try {
        return inspectSnapshot(copy, snapshotDigest(copy));
      } finally {
        Deno.removeSync(copy);
      }
    };
    try {
      eq(inspect()?.branchConfirmed, 1);
      eq(db.q.dashboardPublications(issue)[0]?.publication, 42);
      peer.exec(
        "CREATE TEMP TABLE saved AS SELECT * FROM github_branch_history; DELETE FROM github_branch_history",
      );
      eq(db.q.dashboardPublications(issue)[0]?.publication, null);
      peer.exec("INSERT INTO github_branch_history SELECT * FROM saved");
      eq(db.q.dashboardPublications(issue)[0]?.publication, 42);
      peer.prepare(
        "UPDATE operations SET receipt=json_set(receipt,'$.number',43) WHERE id=?",
      ).run(op.id);
      eq(inspect(), null);
      eq(db.q.dashboardPublications(issue)[0]?.publication, null);
    } finally {
      peer.close();
    }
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
