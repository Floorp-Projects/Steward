import { deferOpening } from "./manual_intake.ts";
import { review } from "./dashboard_review.ts";
import { stageTransition } from "./dashboard_jira.ts";
import { dashboardAuthority } from "./dashboard_authority.ts";
import { config as rankingFixture } from "./ranking.ts";
import { rankingPage } from "../priority_monitor.ts";
import { NotSent } from "../outbox.ts";
import { dashboardApi } from "../dashboard.ts";
import { Checkpoints } from "../checkpoints.ts";
import { dashboardBacklog } from "./dashboard_backlog.ts";
import { api as githubApi, signedDelivery } from "./signed_case.ts";
import { control } from "../controls.ts";
import { ContractQuota } from "../contract_quota.ts";
import { KnowledgeLedger } from "../knowledge_ledger.ts";
import { KnowledgeFixture } from "./knowledge.ts";
import { deliverServices } from "../service_delivery.ts";
import { runRoleFlow } from "../role_flow.ts";
import { driverFixture, fake as roleTransport } from "./role_fixture.ts";
// Browser tests only. Localhost simulates the HTTPS entry point and replaces
// the provider redirect with a signed, in-memory identity. Never deploy this.
import { openDashboard } from "../dashboard_server.ts";
import { initializeReceiver, openReceiver } from "../receiver_store.ts";
import { issuer } from "./workspace.ts";
import { REPO } from "../queue.ts";
import { MockGVisor, Worker } from "../worker.ts";
import { opened, sample } from "../demo.ts";
import { TrackingLedger } from "../tracking_ledger.ts";
import { site, TrackingFixture } from "./services.ts";
import { recordBaseline, recordProposal } from "../case_record.ts";
import { previewInvestigation, trackingAdapter } from "../tracking.ts";
let local = "";
const origin = "https://dashboard.invalid";
const fake = await issuer("local");
const [registered, scenario] = Deno.args;
if (!registered || Deno.args.length > 2) {
  throw Error("Expected a new dashboard fixture path");
}
initializeReceiver(registered, 17);
const queue = openReceiver(registered, 17);
const host = new MockGVisor();
const worker = new Worker(queue, host);
const retirement = scenario === "--retirement";
const trackingLedger = new TrackingLedger(":memory:");
let jiraVisible = "recent";
const workflowTest = scenario === "--workflow";
if (workflowTest) await review(queue);
queue.receive(opened(7));
await stageTransition(queue, trackingLedger, 7);
const active = worker.start()!;
queue.receive(opened(8));
await stageTransition(queue, trackingLedger, 8);
queue.note(8, "tabs", "approved", "spec-2", "owner", "new");
const { driver } = driverFixture();
const expires = Date.now() + 3600000;
driver.reuse = {
  authority: "fixture",
  read: () => ({
    issue: 7,
    attempt: active.attempt,
    actor: 2,
    originIssue: 8,
    note: 1,
    feature: "tabs",
    summary: "new",
    source: "spec-2",
    record: 10,
    authority: "fixture",
    expires,
  }),
};
const inspect = driver.inspect;
driver.inspect = (r) =>
  r.role !== "investigate"
    ? inspect(r, new AbortController().signal)
    : Promise.resolve({
      ...r,
      receipt: r.run + "/question",
      outcome: "question",
      question: {
        kind: "compatibility",
        options: [
          {
            proposal: "従来の保存形式を維持する",
            impact: "旧版と共用できるが、保守対象が増える",
          },
          {
            proposal: "新しい保存形式へ移行する",
            impact: "旧版で読み込むには変換が必要になる",
          },
        ],
      },
    });
if (await runRoleFlow(queue, worker, active, driver) !== "blocked") {
  throw Error("Expected decision");
}
const wiki = new KnowledgeFixture();
const knowledge = {
  ...wiki.options(),
  ledger: new KnowledgeLedger(":memory:"),
  canView: () => true,
};
const note = () => queue.outbox.pending().find((o) => o.event === "knowledge")!;
await wiki.review(note());
await deliverServices(queue, { knowledge }, new AbortController().signal);
wiki.approvals.clear();
queue.note(8, "tabs", "approved", "spec-3", "owner", "follow-up");
if (!queue.roles.pendingChoice(7)?.needsReconfirmation) {
  throw Error("Expected changed dependency");
}
await wiki.review(note());
queue.note(7, "search", "hypothesis", "spec-4", "owner", "draft");
for (let n = 0; n < 2; n++) {
  const job = queue.claim();
  if (job?.issue !== 8) throw Error("Expected failure fixture");
  queue.release(job, "fixture", {
    stage: "failed",
    reason: "synthetic timeout",
  });
}
if (queue.get(8)?.hold !== "unchanged") {
  throw Error("Expected repeated failure");
}
const change = {
  authority: "fixture",
  record: 42,
  issue: 8,
  revision: queue.revision(8),
  attempt: 2,
  hold: "unchanged" as const,
  kind: "environment" as const,
  summary: "検証用の実行環境を更新し、起動時間の短縮を確認しました。",
  before: "sha256:" + "a".repeat(64),
  after: "sha256:" + "b".repeat(64),
  expires: Date.now() + 3600000,
};
queue.receive(opened(11));
const qaJob = queue.claim();
if (qaJob?.issue !== 11) throw Error("Expected QA fixture");

let canReadNotes = true;
if (
  !recordBaseline(queue, qaJob, {
    os: "Windows",
    version: "12",
    steps: ["synthetic-step"],
    actual: "lost",
    expected: "visible",
    impact: "tabs",
    reproduced: true,
    before: "hidden",
    criteria: ["visible"],
  }) ||
  !recordProposal(queue, qaJob, {
    cause: "synthetic-cause",
    fix: "synthetic-change",
    after: "visible",
    risks: "order",
    sha: "a".repeat(40),
    regression: "tabs",
    approaches: [{
      accepted: true,
      plan: "restore",
      reason: "consistent",
      decidedBy: "synthetic-actor",
    }],
  })
) throw Error("Missing test investigation");
const cloud = new TrackingFixture(11);
const approved = new Map();
for (const op of queue.outbox.pending("confluence")) {
  if (op.issue !== 11 || !["baseline", "proposal"].includes(op.event)) continue;
  const reviewer = "synthetic-approver";
  approved.set(op.id, {
    reviewer,
    approvedDigest: previewInvestigation(op, site, reviewer).digest,
  });
}
const adapter = trackingAdapter(trackingLedger, {
  ...cloud.options(queue),
  reviewedInvestigation: (id) => approved.get(id) ?? null,
});
await queue.outbox.drainRoutes((op) =>
  op.issue === 11 && op.target === "confluence" ? adapter : undefined
);
queue.release(qaJob, "qa-fixture", { stage: "qa", sha: "a".repeat(40) });
if (
  !queue.formalWaits.begin(11, queue.modeRevision(), queue.revision(11))(
    "schedule",
  )
) throw Error("Expected QA wait");
queue.receive(opened(23));
const mergeJob = queue.claim();
if (mergeJob?.issue !== 23) throw Error("Expected merge fixture");
queue.release(mergeJob, "merge-fixture", { stage: "qa", sha: sample.sha });
queue.expect(23, sample.sha, sample.run);
if (
  queue.result(23, sample) !== "review" ||
  !queue.formalWaits.begin(
    23,
    queue.modeRevision(),
    queue.revision(23),
    "review",
  )("mergeProof")
) throw Error("Expected pending merge");
queue.receive(opened(12));
await stageTransition(queue, trackingLedger, 12, true);
const stoppedJob = queue.claim();
if (stoppedJob?.issue !== 12) throw Error("Expected stopped fixture");
queue.release(stoppedJob, "private-checkpoint", {
  stage: "blocked",
  reason: "workspace profile changed",
});
queue.receive(opened(900001));
queue.resolve(900001, queue.revision(900001), {
  kind: "duplicate",
  identical: true,
  tracker: 900002,
}, "ja");
queue.reopen(900001, "synthetic", "recheck");
if (!queue.deferIssueRead(queue.claimCandidate()!, 404, Date.now() + 3600000)) {
  throw Error("Expected recheck");
}
const contractScope = { contract: "private-fixture", unit: "fixture-unit" };
let observed = Date.now() - 60000;
const sampleQuota = (fail = false) =>
  new ContractQuota({
    ...contractScope,
    maxAgeMs: 10000,
    read: (nonce) =>
      fail ? Promise.resolve(null) : Promise.resolve({
        ...contractScope,
        nonce,
        asOf: observed,
        expires: observed + 120000,
        active: true,
        paidFallback: false,
        remaining: 3,
      }),
  }, queue.contracts).refresh(new AbortController().signal);
await sampleQuota();
let nonce = "";
const opening = {
  issue: 9,
  delivery: "open9",
  action: "opened",
  state: "open",
  assigned: false,
  updatedAt: "2026-12-01T00:00:00Z",
} as const;
const ten = { ...opening, issue: 10, delivery: "open10" };
queue.github.observe(ten);
queue.github.confirm(10, 1, "normal", { ...ten, author: "User" });
if (
  !queue.resolve(10, queue.revision(10), {
    kind: "duplicate",
    identical: true,
    tracker: 900002,
  }, "ja")
) throw Error("Missing pending close");
const closed = {
  ...opening,
  delivery: "close9",
  action: "closed",
  state: "closed",
  updatedAt: "2026-12-01T00:00:01Z",
} as const;
queue.github.observe(opening);
queue.github.confirm(9, 1, "normal", { ...opening, author: "User" });
const when = "2026-12-01T00:00:02Z";
const user = { type: "User", id: 145 };
const payload = {
  repository: { full_name: REPO },
  issue: {
    number: 9,
    user,
    state: "closed",
    closed_at: closed.updatedAt,
    updated_at: when,
    assignees: [],
  },
};
for (const action of ["created", "deleted"]) {
  const notify = await signedDelivery("issue_comment", {
    ...payload,
    issue: { ...payload.issue, number: 10 },
    sender: user,
    action,
    comment: {
      id: 5010,
      user,
      issue_url: githubApi + "/issues/10",
      created_at: when,
      updated_at: when,
    },
  });
  if ((await notify(queue, "10-" + action)).status !== 202) {
    throw Error("Missing notice");
  }
}
const followup = await signedDelivery("issue_comment", {
  ...payload,
  sender: user,
  action: "created",
  comment: {
    id: 5223,
    user,
    issue_url: githubApi + "/issues/9",
    created_at: when,
    updated_at: when,
  },
});
if (
  (await followup(queue, "followup9")).status !== 202 ||
  queue.github.followups.waiting()
) throw Error("Expected deferred followup");
const closing = await signedDelivery("issues", {
  ...payload,
  issue: { ...payload.issue, updated_at: closed.updatedAt },
  action: "closed",
  sender: { type: "User", id: 146 },
});
if (
  (await closing(queue, "close9")).status !== 202 ||
  queue.github.followups.waiting()
) throw Error("Expected pending close");
if (
  queue.github.confirm(9, queue.github.get(9)!.revision, "normal", {
      ...closed,
      updatedAt: when,
      author: "User",
    }) !== "closed" || !queue.github.followups.waiting()
) throw Error("Expected human close");
for (const issue of [13, 14]) {
  const start = { ...opening, issue, delivery: "start-" + issue };
  queue.github.observe(start);
  queue.github.confirm(issue, 1, "normal", { ...start, author: "User" });
  for (let n = 0; n < 2; n++) {
    const early = await signedDelivery("issue_comment", {
      ...payload,
      issue: { ...payload.issue, number: issue },
      sender: user,
      action: "created",
      comment: {
        id: issue * 1000 + n,
        user,
        issue_url: githubApi + "/issues/" + issue,
        created_at: when,
        updated_at: when,
      },
    });
    if ((await early(queue, "early-" + issue + "-" + n)).status !== 202) {
      throw Error("Missing early notice");
    }
  }
  if (issue === 14) {
    // One notice stays unmatched, the other reports a different closure on edit.
    const edit = await signedDelivery("issue_comment", {
      ...payload,
      issue: { ...payload.issue, number: issue, closed_at: when },
      sender: user,
      action: "edited",
      comment: {
        id: 14001,
        user,
        issue_url: githubApi + "/issues/14",
        created_at: when,
        updated_at: when,
      },
    });
    if ((await edit(queue, "closure-edit")).status !== 202) {
      throw Error("Missing closure edit");
    }
    const later = {
      ...closed,
      issue,
      delivery: "later-" + issue,
      updatedAt: when,
    };
    queue.github.observe(later);
    if (
      queue.github.confirm(issue, queue.github.get(issue)!.revision, "normal", {
        ...later,
        author: "User",
      }) !== "closed"
    ) throw Error("Expected other close");
  }
}
if (
  control(queue, worker, { id: "discord/private-fixture", grants: ["view"] }, {
    action: "pause",
  }, "410")
) throw Error("Unexpected grant");
const now = Date.now();
let receiverAt = now - 300000;
const receiverWatch = queue.observations.receiver(() => receiverAt);
receiverWatch.pulse();
receiverWatch.response(409);
receiverAt += 5000;
receiverWatch.response(413);
receiverAt += 10000;
receiverWatch.response(503);
receiverAt = now;
receiverWatch.pulse();
const openingEcho = queue.observations.begin(
  "transitions",
  3600000,
  now - 6000,
);
queue.observations.finish(openingEcho, "processed", now - 5000);
const recheck = queue.observations.begin("reassessments", 3600000, now - 6000);
queue.observations.finish(
  recheck,
  queue.github.followups.needsAttention() ? "waiting" : "idle",
  now - 5000,
);
const observedWorker = queue.observations.begin("worker", 3600000, now - 6000);
const activeCheck = queue.observations.begin(
  "activeIssue",
  3600000,
  now - 6000,
);
queue.observations.finish(activeCheck, "idle", now - 5000);
queue.observations.finish(observedWorker, "idle", now - 5000);
const backlog = queue.observations.begin("backlog", 60000, now - 180000);
queue.observations.finish(backlog, "processed", now - 170000);
const jira = queue.observations.begin("jira", 60000, now - 150000);
queue.observations.finish(jira, "waiting", now - 145000);
queue.observations.begin("jira", 60000, now - 80000);
const discord = queue.observations.begin("discord", 60000, now - 120000);
const posts = queue.observations.begin("discordPosts", 3600000, now - 1200);
queue.observations.finish(posts, "dispatching", now - 1000);
queue.observations.finish(discord, "unavailable", now - 110000);
queue.observations.stop(discord, now - 100000);
const creation = queue.observations.begin(
  "discordThreads",
  3600000,
  now - 1200,
);
queue.observations.finish(creation, "unconfirmed", now - 1000);
const archive = queue.observations.begin("archive", 3600000, now - 1200);
queue.observations.finish(
  archive,
  retirement ? "unavailable" : "capacityLow",
  now - 1000,
);
const incoming = queue.observations.begin("discordInbox", 3600000, now - 1200);
queue.observations.finish(incoming, "unconfirmed", now - 1000);
if (retirement) {
  const seed = dashboardApi({
    origin,
    queue,
    worker: "supervised",
    identify: () => ({
      id: "google/synthetic-hours",
      grants: ["view", "hours"],
    }),
  });
  for (const start of ["2026-01-01", "2026-01-15"]) {
    const response = await seed(
      new Request(origin + "/api", {
        method: "POST",
        headers: {
          origin,
          "Content-Type": "text/plain",
          "X-Steward-Command": crypto.randomUUID(),
          "X-Steward-Revision": String(queue.modeRevision()),
        },
        body: "/hours " + start +
          " investigation=120 review=60 rework=40 supervision=0 research=90 release=10",
      }),
    );
    if (!response.ok) throw Error("Missing baseline week");
  }
  // Drive the real queue projection with synthetic reservations. No writer.
  queue.receive(opened(18));
  const draftJob = queue.claim();
  if (draftJob?.issue !== 18) throw Error("Missing branch fixture");
  queue.release(draftJob, "fixture", { stage: "qa", sha: "a".repeat(40) });
  for (const issue of [11, 18]) {
    const op = queue.outbox.pending("github").find((row) =>
      row.issue === issue && row.event === "qa"
    );
    if (!op) throw Error("Missing QA reservation");
    const intent = {
      issue,
      operation: op.id,
      repo: REPO,
      head: "steward/" + issue,
      base: "main",
      botId: 8,
      sha: "a".repeat(40),
      baseSha: "b".repeat(40),
      expected: null,
      previousReceipt: null,
      issueUpdatedAt: "2026-12-01T00:00:00Z",
      digest: "sha256:" + "c".repeat(64),
      key: "Floorp/branch/" + issue + "/" + op.id,
    } as const;
    const branches = queue.github.branches;
    if (!branches.reserve(op, intent, queue.modeRevision())) {
      throw Error("Missing branch reservation");
    }
    if (
      issue === 18 &&
      !branches.reject(intent, {
        kind: "fenced-absent",
        intent,
        fence: "private-decision",
      })
    ) throw Error("Missing branch rejection");
  }
  const lineage = crypto.randomUUID();
  Object.assign(host, { lineage });
  const store = new Checkpoints(":memory:");
  try {
    const saved = driverFixture().driver;
    saved.open = ({ role }) =>
      roleTransport("synthetic-22/" + role, [], [], false);
    saved.handoff = {
      store,
      lineage,
      maxBytes: 10,
      capture: (origin) =>
        Promise.resolve({
          ...origin,
          base: "b".repeat(40),
          bytes: Uint8Array.of(1),
        }),
      review: (r) =>
        Promise.resolve({
          ...r,
          approval: 1,
          approved: true,
          eligible: true,
          next: "private-step",
          condition: "private-condition",
          validUntil: r.destination === null ? expires : 1,
        }),
      install() {
        throw Error("Unexpected installation");
      },
      inspect() {
        throw Error("Unexpected inspection");
      },
    };
    queue.receive(opened(22));
    if (await runRoleFlow(queue, worker, worker.start()!, saved) !== "qa") {
      throw Error("Missing checkpoint");
    }
    queue.expect(22, sample.sha, sample.run);
    if (
      queue.result(22, { ...sample, qa: "failed" }) !== "queued" ||
      await runRoleFlow(queue, worker, worker.start()!, saved) !== "blocked" ||
      queue.workspaceReview(22)?.kind !== "restore"
    ) throw Error("Missing expired approval");
  } finally {
    store.close();
  }

  queue.receive(opened(21));
  if (worker.start()?.issue !== 21) throw Error("Missing orphan");
  host.loseOwner("21/1");
  if (!new Worker(queue, host).reconcileOrphan("21/1")) {
    throw Error("Missing retirement");
  }
  for (
    const [issue, reason] of [[16, "role preparation timed out"], [
      17,
      "role flow timed out",
    ]] as const
  ) {
    queue.receive(opened(issue));
    const held = worker.start();
    if (
      held?.issue !== issue ||
      !worker.stop(held, "private-stop-ref", {
        stage: "blocked",
        hold: "interrupted",
        reason,
      })
    ) throw Error("Missing deadline fixture");
  }
  queue.receive(opened(24));
  const dispatch = worker.start();
  if (
    dispatch?.issue !== 24 || !worker.stop(dispatch, "private-stop-ref", {
      stage: "blocked",
      reason: "role handoff unconfirmed",
    }) || queue.workspaceReview(24)
  ) throw Error("Unexpected dispatch recovery");
  // All attempts stop at the synthetic boundary. Only #21 is proven unsent.
  queue.outbox.reserve(17, "reporter", ["github"], "private-question");
  for (let i = 0; i < 3; i++) {
    await queue.outbox.drainRoutes((op) =>
      (op.issue === 17 && op.target === "github") ||
        ([21, 16].includes(op.issue) && op.target === "discord")
        ? {
          apply() {
            if (op.issue === 21) throw new NotSent();
            throw Error("private-response");
          },
          lookup: () => ({ kind: "unknown" }),
        }
        : undefined
    );
  }
  queue.outbox.withdrawGitHub(17);
  queue.receive(opened(20));
  const interrupted = worker.start();
  if (interrupted?.issue !== 20) {
    throw Error("Missing interrupted quota fixture");
  }
  host.confirm = false;
  if (
    worker.stop(interrupted, "private-stop-ref", {
      stage: "blocked",
      hold: "quota",
      reason: "contract quota exhausted",
    }) ||
    !queue.requestMode("emergency")
  ) throw Error("Quota interruption unavailable");
  host.confirm = true;
  if (!worker.recover("20/1") || !queue.requestMode("running")) {
    throw Error("Missing interrupted quota");
  }
  queue.receive(opened(15));
  const job = worker.start();
  if (job?.issue !== 15) throw Error("Missing retirement fixture");
  host.confirm = false;
  if (
    worker.stop(job, "private-stop-ref", {
      stage: "reporter",
      reason: "private-stop-reason",
    })
  ) throw Error("Unexpected release");
  // The browser harness signals a separate worker pass after checking
  // the emergency lock. No dashboard request can drive the host.
  void Deno.stdin.read(new Uint8Array(1)).then((n) => {
    if (n !== 1 || queue.mode() !== "emergency") {
      throw Error("Expected emergency");
    }
    host.confirm = true;
    if (!worker.recover("15/1")) throw Error("Retirement not confirmed");
    console.log("released");
  });
}
const handoffs = scenario === "--backlog"
  ? await dashboardBacklog(queue, worker, { ...payload.issue, number: 13 })
  : undefined;
queue.observations.watch("ranking", 3600000).start()("idle");
if (scenario === "--delivery-pages") {
  queue.receive(opened(99));
  const rank = rankingPage(queue, {
    ...rankingFixture,
    limit: 100,
    read: (subject, s) =>
      subject.issue === 99
        ? rankingFixture.read(subject, s)
        : Promise.resolve(null),
  }, new AbortController().signal);
  if ((await rank(0)).state !== "processed") {
    throw Error("Missing ranking fixture");
  }
  const retry = await rank(0);
  if (retry.state !== "waiting") {
    throw Error("Expected previously applied review");
  }
  queue.observations.watch("ranking", 3600000).start()(retry.state);
  for (let i = 101; i <= 127; i++) queue.receive(opened(i));
  await queue.outbox.drainRoutes((op) =>
    op.issue >= 101 && op.issue <= 127 && op.target === "discord"
      ? {
        apply() {
          throw Error("private-response");
        },
        lookup: () => ({ kind: "unknown" }),
      }
      : undefined
  );
}
const withdraw = scenario === "--authority"
  ? await dashboardAuthority(queue)
  : undefined;
let hoursRevoked = false;
if (!scenario) deferOpening(queue, 920817);
const { handler: handle } = openDashboard(registered, 17, {
  handoffs,
  sample: () => {
    throw Error("synthetic measurement unavailable");
  },
  knowledge,
  contractScope,
  origin,
  failureReview: {
    authority: "fixture",
    read: (issue) => issue === 8 ? change : null,
  },
  timeoutMs: 2000,
  sessionSeconds: 300,
  loginSeconds: 60,
  tracking: {
    site,
    ledger: trackingLedger,
    canView: (_actor, service, issue) =>
      service === "jira"
        ? jiraVisible === "late" || (jiraVisible === "limited" && issue === 7)
        : issue !== 11 || canReadNotes,
  },
  provider: {
    audience: "synthetic",
    directory: () =>
      new Map([[
        "fixture",
        retirement
          ? hoursRevoked
            ? ["view", "emergency", "resume", "decision"]
            : ["view", "emergency", "resume", "decision", "hours"]
          : scenario === "--delivery-pages"
          ? ["view", "pause", "resume", "decision", "priority"]
          : ["view", "pause", "resume", "decision"],
      ]]),
    keys: () => [fake.key],
    exchange: async ({ code }) => {
      if (code !== "synthetic" || !nonce) throw Error();
      const t = Math.floor(Date.now() / 1000);
      return await fake.sign({
        iss: "https://accounts.google.com",
        sub: "fixture",
        hd: "floorp.app",
        aud: "synthetic",
        nonce,
        email_verified: true,
        iat: t - 1,
        exp: t + 200,
      });
    },
  },
});
Deno.serve({
  hostname: "127.0.0.1",
  port: 0,
  onListen: ({ port }) => {
    local = "http://127.0.0.1:" + port;
    console.log(local);
  },
}, async (req) => {
  const u = new URL(req.url);
  if (u.origin !== local) return new Response(null, { status: 400 });
  const headers = new Headers(req.headers);
  if (
    workflowTest && u.pathname === "/api" && req.method === "GET" &&
    headers.get("X-Fixture-CI") === "failed"
  ) {
    queue.observeWorkflowAttempts(
      { pr: 240, sha: "a".repeat(40), repositoryId: 7, workflowId: 11 },
      new Map([[801, 1]]),
      1,
      new Set([801]),
    );
  }
  headers.delete("X-Fixture-CI");
  if (
    withdraw && req.method === "GET" && u.pathname === "/api" &&
    headers.get("X-Fixture-Review") === "withdraw"
  ) await withdraw();
  headers.delete("X-Fixture-Review");
  // Test-only measurements let the same browser session observe recovery.
  if (
    req.method === "POST" && u.pathname === "/api" &&
    headers.get("X-Fixture-Hours") === "revoke"
  ) hoursRevoked = true;
  headers.delete("X-Fixture-Hours");
  const quota = headers.get("X-Fixture-Quota");
  if (
    req.method === "GET" && u.pathname === "/api" &&
    (quota === "fail" || quota === "restore")
  ) {
    observed++;
    await sampleQuota(quota === "fail");
  }
  headers.delete("X-Fixture-Quota");
  const sample = headers.get("X-Fixture-Archive");
  if (
    req.method === "GET" && u.pathname === "/api" &&
    (sample === "capacityFull" || sample === "capacityOk" ||
      sample === "capacityLow")
  ) {
    const cycle = queue.observations.begin("archive", 3600000, Date.now());
    queue.observations.finish(cycle, sample);
  }
  const postState = headers.get("X-Fixture-Post");
  if (
    req.method === "GET" && u.pathname === "/api" &&
    (postState === "lookupOnly" || postState === "idle" ||
      postState === "dispatching")
  ) {
    const posted = queue.observations.begin(
      "discordPosts",
      3600000,
      Date.now(),
    );
    queue.observations.finish(
      posted,
      postState,
    );
  }
  const delay = headers.get("X-Fixture-Jira");
  if (req.method === "GET" && u.pathname === "/api") {
    const marker = headers.get("X-Fixture-Worker");
    if (marker === "held" || marker === "normal") {
      const cycle = queue.observations.begin("worker", 3600000);
      queue.observations.finish(
        cycle,
        marker === "held" ? "workspaceUntracked" : "idle",
      );
    }
    const connection = headers.get("X-Fixture-Gateway");
    const seen = Date.now() - (connection === "stale" ? 90000 : 0);
    const gateway = queue.observations.begin("discordGateway", 60000, seen);
    queue.observations.finish(
      gateway,
      connection === "gatewayWaiting" || connection === "gatewayReleased" ||
        connection === "gatewayDenied"
        ? connection
        : connection === "stale"
        ? "gatewayReleased"
        : "gatewayHeld",
      seen,
    );
    if (connection === "gatewayDenied") queue.observations.stop(gateway);
    receiverAt = Date.now() -
      (headers.get("X-Fixture-Receiver") === "stale" ? 90000 : 0);
    receiverWatch.pulse();
  }
  headers.delete("X-Fixture-Worker");
  headers.delete("X-Fixture-Gateway");
  headers.delete("X-Fixture-Receiver");
  if (
    req.method === "GET" && u.pathname === "/api" &&
    (delay === "late" || delay === "recent" || delay === "finished")
  ) {
    const at = Date.now();
    const prior = queue.observations.begin("jira", 60000, at - 430000);
    queue.observations.finish(prior, "waiting", at - 420000);
    const current = queue.observations.begin(
      "jira",
      60000,
      at - (delay === "recent" ? 10000 : 400000),
    );
    if (delay === "finished") {
      queue.observations.finish(current, "processed", at);
    }
  }
  jiraVisible = delay ?? "recent";
  canReadNotes = delay !== "late" && delay !== "limited";
  headers.delete("X-Fixture-Jira");
  headers.delete("X-Fixture-Archive");
  headers.delete("X-Fixture-Post");
  if (req.method === "POST") {
    if (headers.get("Origin") !== local) {
      return new Response(null, { status: 403 });
    }
    headers.set("Origin", origin);
  }
  const res = await handle(
    new Request(origin + u.pathname + u.search, {
      method: req.method,
      headers,
      body: req.method === "POST" ? await req.arrayBuffer() : undefined,
    }),
  );
  if (res.status === 303 && u.pathname === "/auth/login") {
    const auth = new URL(res.headers.get("Location")!);
    if (auth.origin !== "https://accounts.google.com") {
      throw Error("Unexpected provider");
    }
    nonce = auth.searchParams.get("nonce")!;
    res.headers.set(
      "Location",
      "/auth/callback?code=synthetic&state=" + auth.searchParams.get("state"),
    );
  }
  if (res.headers.get("Location")?.startsWith("http")) {
    return new Response(null, { status: 403 });
  }
  return res;
});
