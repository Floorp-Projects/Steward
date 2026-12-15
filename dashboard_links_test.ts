import { DatabaseSync } from "node:sqlite";
import { previewInvestigation, trackingScope } from "./tracking.ts";
import { previewPriority, type PriorityApproval } from "./tracking_priority.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { opened } from "./demo.ts";
import { dashboardApi } from "./dashboard.ts";
import { type Principal, snapshot } from "./controls.ts";
import { trackingAdapter } from "./tracking.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { site, TrackingFixture } from "./testing/services.ts";
import { type Plan, rescheduleCheck, schedule } from "./actions.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
  type FormalSources,
} from "./formal_qa.ts";
import { recordBaseline, recordProposal } from "./case_record.ts";

const viewer: Principal = { id: "google/fixture", grants: ["view"] };
const issue = 88;
const sha = "a".repeat(40);
const base = "https://github.com/" + REPO;
const origin = "https://dashboard.invalid";
const get = () => new Request(origin + "/api");
function check(value: unknown): asserts value {
  if (!value) throw Error("Dashboard reference assertion failed");
}

function proposal(q: Queue, overrides?: Record<string, unknown>) {
  q.outbox.drain({
    lookup: () => ({ kind: "unknown" }),
    apply: (_key, op) =>
      op.target === "github" && op.event === "qa"
        ? JSON.stringify({
          repo: REPO,
          issue,
          id: op.id,
          number: 240,
          base: "main",
          head: "steward/88",
          sha,
          digest: "d".repeat(64),
          privateField: "excluded-private-data",
          ...overrides,
        })
        : "synthetic",
  });
}

Deno.test("未送信の変更や確認できない PR 番号を表示せず、現行 SHA に一致した受領だけからリンクを作る", () => {
  for (
    const patch of [
      { repo: "elsewhere" },
      { id: 12 },
      { issue: 3 },
      { number: 0 },
      { number: 1.1 },
      { head: "unexpected" },
      { sha: "d".repeat(40) },
      { digest: "invalid" },
      { draftBinding: "sha256:" + "e".repeat(64) },
      undefined,
    ]
  ) {
    const q = new Queue();
    try {
      q.receive(opened(issue));
      q.release(q.claim()!, "local-reference", { stage: "qa", sha });
      const unconfirmed = snapshot(q, viewer);
      check(
        !unconfirmed.jobs[0].links.length &&
          !JSON.stringify(unconfirmed).includes(sha),
      );
      proposal(q, patch);
      const state = snapshot(q, viewer);
      const links = state.jobs[0].links;
      if (patch) check(!links.length);
      else {
        check(
          links.length === 2 && links[0].href === base + "/pull/240" &&
            links[1].href === base + "/commit/" + sha,
        );
        const raw = JSON.stringify(state);
        check(
          !raw.includes("excluded-private-data") &&
            !raw.includes("local-reference"),
        );
        check(
          !raw.includes('"sha"') && !raw.includes('"expected"') &&
            !raw.includes("steward/88"),
        );
        check(q.changeHead(issue, sha, "b".repeat(40)));
        check(!snapshot(q, viewer).jobs[0].links.length);
      }
    } finally {
      q.close();
    }
  }
});

async function review(q: Queue) {
  q.receive(opened(issue));
  const job = q.claim()!;
  check(recordBaseline(q, job, {
    os: "Windows",
    version: "12",
    steps: ["restore tab"],
    actual: "hidden",
    expected: "visible",
    impact: "tabs",
    reproduced: true,
    before: "failed",
    criteria: ["visible"],
  }));
  check(recordProposal(q, job, {
    cause: "selection",
    approaches: [
      {
        plan: "restore",
        accepted: true,
        reason: "consistent",
        decidedBy: "excluded-actor",
      },
    ],
    fix: "restore selection",
    after: "visible",
    risks: "order",
    sha,
    regression: "_qa/tabs.yaml",
  }));
  q.release(job, "local-reference", { stage: "qa", sha });
  const run = { sha, runId: 933, attempt: 2 };
  const ci = { runId: 801, attempt: 1 };
  const plan: Plan = {
    ...run,
    enabled: true,
    version: "12",
    build: "42",
    required: ["build"],
    checkRuns: { build: ci },
    cases: [{ os: "windows", name: "restore" }],
    excluded: { macos: "not affected", linux: "not affected" },
  };
  check(schedule(q, issue, plan));
  check(!snapshot(q, viewer).jobs[0].links.length);
  const digest =
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const facts: FormalFacts = {
    change: {
      repo: REPO,
      issue,
      pr: 240,
      sha,
      base: "b".repeat(40),
      diffDigest: "sha256:" + "c".repeat(64),
      implementers: ["excluded-actor"],
    },
    qa: {
      repo: REPO,
      issue,
      mode: "enforce",
      conclusion: "passed",
      plan,
      artifacts: [{
        ...run,
        ...plan.cases[0],
        id: 19,
        digest,
        version: "12",
        build: "42",
        status: "passed",
      }],
    },
    checks: [{ ...ci, repo: REPO, name: "build", sha, status: "passed" }],
  };
  const context = (await formalContext(q, issue, facts))!.digest;
  const evidence = { caseIndex: 0, outcome: "passed" } as const;
  const sources: FormalSources = {
    change: () => Promise.resolve(facts.change),
    latestQA: () => Promise.resolve(facts.qa),
    requiredChecks: () => Promise.resolve(facts.checks),
    verification: () =>
      Promise.resolve({
        context,
        id: "verify-ref",
        actor: "excluded-verifier",
        criteria: [evidence],
        regression: evidence,
      }),
    review: () =>
      Promise.resolve({
        context,
        id: "review-ref",
        actor: "excluded-reviewer",
        verdict: "approved",
        unresolvedMajor: 0,
      }),
    archive: () =>
      Promise.resolve({
        ...run,
        id: 19,
        digest,
        repo: REPO,
        bytes: new TextEncoder().encode("abc"),
      }),
  };
  check(await assessFormalQA(q, issue, sources) === "review");
  return run;
}

Deno.test("正式 QA のみ実行と試行にリンクし、必須 CI の再実行後は旧結果を表示しない", async () => {
  const q = new Queue();
  try {
    const run = await review(q);
    const state = snapshot(q, viewer);
    check(state.jobs[0].links.map((x) => x.kind).join() === "pull,commit,qa");
    check(
      state.jobs[0].links[2].href === base + "/actions/runs/933/attempts/2",
    );
    const raw = JSON.stringify(state);
    check(
      !raw.includes("excluded-") && !raw.includes("verify-ref") &&
        !raw.includes("sha256:"),
    );
    check(rescheduleCheck(q, issue, run, "build", { runId: 801, attempt: 2 }));
    check(!snapshot(q, viewer).jobs[0].links.length);
  } finally {
    q.close();
  }
});

Deno.test("正式 QA と PR の受領番号が矛盾する場合やデモでは移動先を推測しない", async () => {
  const q = new Queue();
  try {
    await review(q);
    const address = "http://127.0.0.1:8787";
    const demo = dashboardApi({
      origin: address,
      queue: q,
      worker: new Worker(q, new MockGVisor()),
      identify: () => viewer,
      demo: true,
    });
    const data = await (await demo(new Request(address + "/api"))).json();
    check(!data.jobs[0].links.length && !JSON.stringify(data).includes(sha));
    proposal(q, { number: 241 });
    check(!q.observePullRequest(issue, 241, "conflicting-observation"));
    check(q.get(issue)?.stage === "review");
    check(!snapshot(q, viewer).jobs[0].links.length);
  } finally {
    q.close();
  }
});

Deno.test("調査台帳の受領・対象・現在の閲覧権限を照合し、再分類と機密確定後は参照自体を隠す", async () => {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  const provider = new TrackingFixture(issue);
  const worker = new Worker(q, new MockGVisor());
  let access = true, authenticated = true, reads = 0;
  const endpoint = (projectId = site.projectId) =>
    dashboardApi({
      origin,
      queue: q,
      worker,
      identify: () => authenticated ? viewer : null,
      tracking: {
        site: { ...site, projectId },
        ledger,
        canView: (actor, service, target) => {
          reads++;
          return actor === viewer.id && target === issue &&
            (service === "jira" || access);
        },
      },
    });
  const api = endpoint();
  const state = async () => (await api(get())).json();
  try {
    q.receive(opened(issue));
    const adapter = trackingAdapter(ledger, provider.options(q));
    const dispatch = () =>
      q.outbox.drainRoutes((op) =>
        op.target === "jira" || op.target === "confluence" ? adapter : undefined
      );
    provider.lose = true;
    await dispatch();
    check(!(await state()).jobs[0].links.length);
    await dispatch();
    const both = await state();
    check(both.jobs[0].links[0].href === site.origin + "/browse/DEMO-1");
    check(
      both.jobs[0].links[1].href ===
        site.origin + "/wiki/pages/viewpage.action?pageId=25",
    );
    check(
      !JSON.stringify(both).includes(site.accountId) &&
        !JSON.stringify(both).includes("fingerprint"),
    );
    const wrong = await (await endpoint("888")(get())).json();
    check(!wrong.jobs[0].links.length);
    access = false;
    const restricted = await state();
    check(
      restricted.jobs[0].links.length === 1 &&
        !JSON.stringify(restricted).includes("pageId=25"),
    );
    authenticated = false;
    reads = 0;
    const denied = await api(get());
    check(denied.status === 401 && denied.body === null && reads === 0);
    authenticated = true;
    check(
      q.github.observe({
        issue,
        action: "edited",
        delivery: "edited",
        state: "open",
        assigned: false,
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    );
    check(!(await state()).jobs.length && reads === 0);
    check(
      q.github.confirm(issue, q.github.get(issue)!.revision, "security") ===
        "security",
    );
    check(!JSON.stringify(await state()).includes(site.origin) && reads === 0);
  } finally {
    q.close();
    ledger.close();
  }
});

Deno.test("管理画面のJira順位の承認待ちは閲覧可能な件数だけを返し、照合待ちを混ぜない", async () => {
  const q = new Queue(),
    worker = new Worker(q, new MockGVisor()),
    ledger = new TrackingLedger(":memory:"),
    remote = new TrackingFixture();
  let access = false, reads = 0, approval: PriorityApproval | null = null;
  const options = remote.options(q);
  const handle = dashboardApi({
    origin,
    queue: q,
    worker,
    identify: () => viewer,
    tracking: {
      ...options,
      ledger,
      canView: (_, service) => service === "jira" && access,
      reviewedPriority: () => {
        reads++;
        return approval;
      },
    },
  });
  const state = async () => {
    const value = await (await handle(get())).json();
    check(!JSON.stringify(value).includes("private"));
    return value.priorities;
  };
  try {
    q.receive(opened(issue));
    const adapter = trackingAdapter(ledger, {
      ...options,
      reviewedPriority: () => approval,
    });
    const dispatch = () =>
      q.outbox.drainRoutes((op) => op.target === "jira" ? adapter : undefined);
    await dispatch();
    q.rank(issue, 1, "private-review", "human");
    check((await state()).waiting === 0 && reads === 0);
    access = true;
    check((await state()).waiting === 1);
    const draft = { reviewer: "private-alias", summary: "reviewed" };
    approval = { ...draft, approvedDigest: "wrong" };
    check((await state()).mismatch === 1);
    const op = q.outbox.pending("jira")[0];
    approval.approvedDigest = previewPriority(op, options, draft).digest;
    check((await state()).mismatch === 0);
    remote.lose = true;
    await dispatch();
    approval = null;
    check(
      q.outbox.pending("jira")[0].uncertain && (await state()).waiting === 0,
    );
  } finally {
    ledger.close();
    q.close();
  }
});

Deno.test("管理画面は別キューの進捗受領を使わず、掲載確認済み調査へのリンクを維持する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    other = new Queue(),
    ledger = new TrackingLedger(path),
    db = new DatabaseSync(path);
  try {
    const config = {
      ledger,
      origin: site.origin,
      scope: await trackingScope(site),
      canView: () => true,
    };
    const links = (queue = q) =>
      snapshot(queue, viewer, undefined, undefined, config).jobs[0].links;
    const cloud = new TrackingFixture();
    const approvals = new Map<
      number,
      { reviewer: string; approvedDigest: string }
    >();
    const adapter = trackingAdapter(ledger, {
      ...cloud.options(q),
      reviewedInvestigation: (id) => approvals.get(id) ?? null,
    });
    const drain = () =>
      q.outbox.drainRoutes((op) =>
        op.target === "jira" || op.target === "confluence" ? adapter : undefined
      );
    q.receive(opened(issue));
    other.receive(opened(issue));
    await drain();
    await drain();
    check(links().length === 2);
    check(!links(other).length);
    const job = q.claim()!;
    check(
      recordBaseline(q, job, {
        os: "Windows",
        version: "12",
        steps: ["step"],
        actual: "hidden",
        expected: "shown",
        impact: "tabs",
        reproduced: true,
        before: "failed",
        criteria: ["visible"],
      }),
    );
    const note = q.outbox.pending("confluence").find((o) =>
      o.event === "baseline"
    )!;
    const reviewer = "excluded-reviewer";
    approvals.set(note.id, {
      reviewer,
      approvedDigest: previewInvestigation(note, site, reviewer).digest,
    });
    await drain();
    const page = () => links().find((link) => link.kind === "confluence");
    check(
      ledger.confirmed("confluence", issue)?.intent.investigation?.event ===
        "baseline",
    );
    check(
      page()?.href === site.origin + "/wiki/pages/viewpage.action?pageId=25",
    );
    check(!JSON.stringify(links()).includes(reviewer));
    const update = db.prepare("UPDATE operations SET payload=? WHERE id=?");
    update.run(note.payload + " ", note.id);
    check(!page());
    update.run(note.payload, note.id);
    check(page());
    db.prepare("UPDATE operations SET withdrawn=1 WHERE id=?").run(note.id);
    check(!page());
    check(links().some((l) => l.kind === "jira"));
  } finally {
    db.close();
    ledger.close();
    other.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("送信記録が矛盾した PR は正式 QA から補完せず、記録復旧後に再表示する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), db = new DatabaseSync(path);
  try {
    await review(q);
    proposal(q);
    const links = () => snapshot(q, viewer).jobs[0].links;
    check(links().length === 3);
    for (
      const mutation of [
        "tries=0",
        "error='not sent'",
        "withdrawn=1",
        "generation=-1",
        "receipt=json_set(receipt,'$.issue','88')",
        "receipt=json_set(receipt,'$.number',0)",
        "receipt=json_set(receipt,'$.number',9007199254740993)",
        "receipt='{'",
      ]
    ) {
      const original = db.prepare(
        "SELECT id,receipt,tries,generation FROM operations WHERE target='github' AND event='qa'",
      ).get()!;
      db.exec(
        "UPDATE operations SET " + mutation +
          " WHERE target='github' AND event='qa'",
      );
      check(q.dashboardPublications(issue)[0]?.publication === null);
      check(!q.observePullRequest(issue, 240, "invalid-observation"));
      check(!links().length);
      db.prepare(
        "UPDATE operations SET receipt=?,tries=?,generation=?,error=NULL,withdrawn=0 WHERE id=?",
      ).run(original.receipt, original.tries, original.generation, original.id);
      check(links().length === 3);
    }
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});
