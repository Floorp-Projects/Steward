import { snapshot } from "./controls.ts";
import { trackingScope } from "./tracking.ts";
import { DatabaseSync } from "node:sqlite";
import { snapshotDigest } from "./snapshot.ts";
import { inspectTracking } from "./tracking_snapshot.ts";
import { type Plan, schedule } from "./actions.ts";
import { recordBaseline, recordProposal } from "./case_record.ts";
import { opened } from "./demo.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
} from "./formal_qa.ts";
import { type Operation } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { site, TrackingFixture } from "./testing/services.ts";
import {
  type InvestigationApproval,
  investigationReady,
  investigationStatus,
  previewInvestigation,
  readInvestigation,
  restoreInvestigation,
  trackingAdapter,
  type TrackingOptions,
} from "./tracking.ts";
import { TrackingLedger } from "./tracking_ledger.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Investigation assertion failed");
}
const issue = 88;
const sha = "a".repeat(40);
const digest =
  "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const baseline = {
  os: "Windows",
  version: "12.1",
  steps: ["タブを開く", "再起動"],
  actual: "消失",
  expected: "固定を維持",
  impact: "再設定が必要",
  reproduced: true,
  before: "修正前 <失敗> & 記録",
  criteria: ["タブ維持"],
  unreviewed: "excluded-note",
};
const proposal = {
  cause: "復元漏れ",
  fix: "復元を追加",
  after: "再起動後に維持",
  risks: "他 OS",
  regression: "通常タブ",
  approaches: [{
    accepted: false,
    plan: "すべて固定",
    decidedBy: "reviewer-1",
    reason: "意図と異なる",
  }, {
    accepted: true,
    plan: "選択復元",
    decidedBy: "reviewer-2",
    reason: "個別設定を維持",
  }],
  sha,
};
const key = (op: Operation) =>
  "Floorp/" + op.target + "/" + issue + "/" + op.id;
const approval = (op: Operation, reviewer = "curator") => ({
  reviewer,
  approvedDigest: previewInvestigation(op, site, reviewer).digest,
});
function notes(q: Queue) {
  return q.outbox.pending().filter((op) =>
    op.target === "confluence" &&
    ["baseline", "proposal", "result"].includes(op.event)
  );
}
function begin(q: Queue) {
  check(q.receive(opened(issue)));
  const job = q.claim()!;
  check(recordBaseline(q, job, baseline));
  check(recordProposal(q, job, proposal));
  return job;
}

for (
  const outcome of [
    "lost",
    "conflict",
    "manual",
    "revoked",
    "stopped",
    "claim-revoked",
  ]
) {
  Deno.test(
    "調査追記は応答喪失・版競合・掲載保留を区別し、再起動後に再送しない " +
      outcome,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path), ledger = new TrackingLedger(path);
      const mock = new TrackingFixture();
      const approvals = new Map<number, InvestigationApproval>();
      try {
        begin(q);
        const [op] = notes(q);
        const options = config(q, mock, approvals);
        await deliver(q, ledger, options);
        await deliver(q, ledger, options);
        const prior = mock.page, writes = mock.writes.length;
        approvals.set(op.id, approval(op));
        if (outcome === "claim-revoked") {
          const claim = ledger.begin.bind(ledger);
          ledger.begin = (...args) => {
            if (args[0].investigation) approvals.clear();
            return claim(...args);
          };
        }
        mock.lose = outcome === "lost";
        mock.conflict = outcome === "conflict";
        if (outcome === "manual") {
          mock.page += "<p>manual</p>";
          mock.pageVersion++;
        }
        options.send = async (req) => {
          const response = await mock.http(req);
          if (req.method === "GET" && req.url.includes("/pages/25")) {
            if (outcome === "revoked") approvals.clear();
            if (outcome === "stopped") {
              q.requestMode("emergency");
              q.requestMode("running");
            }
          }
          return response;
        };
        await deliver(q, ledger, options);
        const attempted = outcome === "lost" || outcome === "conflict";
        check(mock.writes.length === writes + Number(attempted));
        check(notes(q)[0].uncertain === attempted);
        check(
          !!ledger.get(key(op)) === attempted && !ledger.investigation(key(op)),
        );
        if (outcome === "manual" || outcome === "conflict") {
          check(mock.page === prior + "<p>manual</p>");
        }
        if (outcome === "revoked" || outcome === "stopped") {
          check(mock.page === prior);
        }
        if (outcome === "claim-revoked") {
          check(
            !approvals.size && mock.page === prior && notes(q)[0].tries === 0,
          );
        }
        const after = mock.page;
        approvals.clear();
        mock.lose = false;
        q.close();
        ledger.close();
        q = new Queue(path);
        ledger = new TrackingLedger(path);
        if (outcome === "lost") {
          mock.page = after.replace("再起動", "編集済");
          await deliver(q, ledger, config(q, mock, approvals));
          check(notes(q)[0].uncertain && !ledger.investigation(key(op)));
          mock.page = after;
        }
        await deliver(q, ledger, config(q, mock, approvals));
        check(
          mock.page === after &&
            mock.writes.length === writes + Number(attempted),
        );
        if (outcome === "lost") {
          check(
            ledger.investigation(key(op))?.record.digest ===
              approval(op).approvedDigest,
          );
          check(notes(q).length === 1 && notes(q)[0].event === "proposal");
        } else {
          check(notes(q).length === 2 && !ledger.investigation(key(op)));
          check(notes(q)[0].uncertain === attempted);
        }
      } finally {
        q.close();
        ledger.close();
        Deno.removeSync(path);
      }
    },
  );
}
async function result(q: Queue) {
  const job = begin(q);
  q.release(job, "excluded-note", { stage: "qa", sha });
  const identity = { sha, runId: 21, attempt: 3 };
  const ci = { runId: 34, attempt: 2 };
  const plan: Plan = {
    ...identity,
    version: "12.2",
    build: "824",
    enabled: true,
    required: ["build"],
    definitionDigest: "sha256:" + "1".repeat(64),
    checkRuns: { build: ci },
    cases: [{ os: "windows", name: "起動" }, { os: "windows", name: "固定" }],
    excluded: { macos: "対象外の理由1", linux: "対象外の理由2" },
  };
  check(schedule(q, issue, plan));
  check(
    q.result(issue, {
      sha,
      run: "21/3",
      mode: "enforce",
      ci: "pending",
      qa: "partial",
      evidenceVerified: false,
      regressionVerified: false,
      reviewClear: false,
      holdReason: "確認待ち",
    }) === "qa",
  );
  const facts: FormalFacts = {
    change: {
      repo: REPO,
      issue,
      pr: 22,
      sha,
      base: "b".repeat(40),
      diffDigest: "sha256:" + "3".repeat(64),
      implementers: ["builder"],
    },
    qa: {
      repo: REPO,
      issue,
      mode: "enforce",
      conclusion: "passed",
      plan,
      artifacts: plan.cases.map((c) => ({
        ...identity,
        ...c,
        digest,
        id: 93,
        version: "12.2",
        build: "824",
        status: "passed",
      })),
    },
    checks: [{ ...ci, repo: REPO, sha, name: "build", status: "passed" }],
  };
  const context = (await formalContext(q, issue, facts))!.digest;
  let downloads = 0;
  check(
    await assessFormalQA(q, issue, {
      change: () => Promise.resolve(facts.change),
      latestQA: () => Promise.resolve(facts.qa),
      requiredChecks: () => Promise.resolve(facts.checks),
      verification: () =>
        Promise.resolve({
          context,
          id: "verify-1",
          actor: "tester",
          criteria: [{ caseIndex: 0, outcome: "passed" }],
          regression: { caseIndex: 1, outcome: "passed" },
        }),
      review: () =>
        Promise.resolve({
          context,
          id: "review-2",
          actor: "tester",
          verdict: "approved",
          unresolvedMajor: 0,
        }),
      archive: (id) => {
        downloads++;
        return Promise.resolve({
          ...identity,
          repo: REPO,
          id,
          digest,
          bytes: new TextEncoder().encode("abc"),
        });
      },
    }) === "review",
  );
  check(downloads === 1);
  return context;
}

function config(
  q: Queue,
  mock: TrackingFixture,
  approved: Map<number, InvestigationApproval>,
): TrackingOptions {
  const revision = q.modeRevision();
  return {
    ...mock.options(q),
    stages: { ...mock.options(q).stages, qa: "検証中", review: "レビュー待ち" },
    reviewedInvestigation: (id) => approved.get(id) ?? null,
    canWrite: (op) => q.outbox.canDispatch(op, revision),
  };
}
async function deliver(
  q: Queue,
  ledger: TrackingLedger,
  options: TrackingOptions,
) {
  const adapter = trackingAdapter(ledger, options);
  await q.outbox.drainRoutes((op) =>
    (op.target === "confluence" || op.target === "jira") &&
      (op.uncertain || investigationReady(op, options))
      ? adapter
      : undefined
  );
}

Deno.test("調査本文と進捗の受領を区別し、CI 原本が失効しても再起動後に同じ版の根拠を読み戻す", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path), ledger = new TrackingLedger(path);
  const mock = new TrackingFixture();
  const approvals = new Map<number, InvestigationApproval>();
  try {
    const context = await result(q);
    const entries = notes(q);
    const progress = q.outbox.pending().find((o) =>
      o.target === "confluence" && o.event === "opened"
    )!;
    const options = config(q, mock, approvals);
    check(investigationStatus(progress, options) === "progress");
    check(
      entries.length === 4 &&
        entries.every((e) =>
          investigationStatus(e, options) === "pending-approval"
        ),
    );
    await deliver(q, ledger, options);
    check(
      ledger.get(key(progress))?.result && !ledger.investigation(key(progress)),
    );
    check(notes(q).every((e) => e.tries === 0));
    check(mock.comments.length && !mock.page.includes("再現手順"));
    for (const op of entries) approvals.set(op.id, approval(op));
    await deliver(q, ledger, options);
    check(notes(q).length === 0);
    check(
      entries.map((e) => ledger.investigation(key(e))?.record.coverage)
        .join() === "record,record,incomplete,formal",
    );
    check(
      entries.every((e) =>
        ledger.investigation(key(e))?.result.receipt.startsWith(
          "investigation/25/",
        )
      ),
    );
    for (
      const value of [
        "Windows",
        "12.1",
        "再起動",
        "消失",
        "固定を維持",
        "再設定が必要",
        "修正前 &lt;失敗&gt; &amp; 記録",
        "採用",
        "不採用",
        "reviewer-1",
        "reviewer-2",
        "意図と異なる",
        "復元漏れ",
        "復元を追加",
        "再起動後に維持",
        "他 OS",
        "通常タブ",
        "確認待ち",
        "21/3",
        "34/2",
        sha,
        "12.2",
        "824",
        "成果物 93",
        digest,
        context,
        "対象外の理由2",
        "builder",
        "verify-1",
        "review-2",
        "tester",
        "curator",
      ]
    ) check(mock.page.includes(value));
    check(
      !mock.page.includes("<失敗>") && !mock.page.includes("excluded-note"),
    );
    check(!JSON.stringify(mock.comments).includes("reviewer-1"));
    check(!JSON.stringify(ledger.head("confluence", issue)).includes("tester"));
    const writes = mock.writes.length;
    q.close();
    ledger.close();
    const file = { path, digest: snapshotDigest(path) };
    const summary = await inspectTracking(file, file);
    check(
      summary && summary.confirmed >= entries.length && !summary.releaseAllowed,
    );
    q = new Queue(path);
    ledger = new TrackingLedger(path);
    const scope = await trackingScope(site);
    const links = (canView = () => true) =>
      snapshot(q, { id: "viewer", grants: ["view"] }, undefined, undefined, {
        scope,
        origin: site.origin,
        ledger,
        canView,
      }).jobs[0].links;
    const page = links().find((l) => l.kind === "confluence");
    check(
      page?.notes?.length === 3 &&
        page.notes.map((n) => n.event).join() === "baseline,proposal,result",
    );
    for (const [i, op] of [entries[0], entries[1], entries[3]].entries()) {
      const note = page.notes[i], step = ledger.investigation(key(op))!;
      check(
        note.version === step.result.version &&
          note.attempt === step.record.attempt &&
          note.coverage === step.record.coverage,
      );
    }
    check(
      page.notes[2].coverage === "formal" &&
        !JSON.stringify(page).includes("curator") &&
        !JSON.stringify(page).includes("reviewer-"),
    );
    let visits = 0;
    const githubOnly = links().filter((l) =>
      l.href.startsWith("https://github.com/")
    );
    check(
      githubOnly.length === 3 && JSON.stringify(links(() =>
            ++visits % 2 === 1
          )) === JSON.stringify(githubOnly) &&
        visits === 4,
    );
    check(!JSON.stringify(links(() => false)).includes("pageId="));
    const read = { ...mock.options(q), canRead: (n: number) => n === issue };
    for (const op of entries) {
      const saved = await readInvestigation(ledger, key(op), read);
      check(saved?.entry === previewInvestigation(op, site, "curator").entry);
    }
    check(mock.writes.length === writes);
    const reads = mock.reads;
    check(
      !await readInvestigation(ledger, key(entries[0]), {
        ...read,
        canRead: () => false,
      }),
    );
    check(
      !await readInvestigation(ledger, key(entries[0]), {
        ...read,
        site: { ...site, parentId: "123" },
      }),
    );
    check(mock.reads === reads);
    let permitted = true;
    check(
      !await readInvestigation(ledger, key(entries[0]), {
        ...read,
        canRead: () => permitted,
        send(req) {
          permitted = false;
          return mock.http(req);
        },
      }),
    );
    mock.page = mock.page.replace("再起動", "手編集");
    const restore = (
      op: Operation,
      canRead = (_issue: number) => true,
      reviewer = "curator",
    ) =>
      restoreInvestigation(q.outbox, ledger, op.issue, op.id, {
        site,
        canRead,
        reviewer,
      });
    for (const op of entries) {
      const record = await restore(op);
      check(
        record?.source === "local-history" &&
          record.entry === previewInvestigation(op, site, "curator").entry,
      );
      check(record.coverage === ledger.investigation(key(op))!.record.coverage);
      check(!await restore(op, () => false));
      check(!await restore(op, () => true, "other"));
    }
    const last = entries[3];
    let grants = 1;
    check(!await restore(last, () => grants-- > 0));
    check(!await restore(progress));
    check(
      !await restoreInvestigation(q.outbox, ledger, issue, last.id, {
        site: { ...site, parentId: "123" },
        canRead: () => true,
        reviewer: "curator",
      }),
    );
    const db = new DatabaseSync(path);
    try {
      const publishedResults = () =>
        links().flatMap((l) => l.notes ?? []).filter((n) =>
          n.event === "result"
        );
      check(publishedResults()[0]?.coverage === "formal");
      const withdraw = db.prepare(
        "UPDATE operations SET withdrawn=? WHERE id=?",
      );
      withdraw.run(1, last.id);
      // An older incomplete QA entry must not replace a withdrawn result.
      check(publishedResults().length === 0);
      withdraw.run(0, last.id);
      check(publishedResults()[0]?.coverage === "formal");
      const step = ledger.get(key(last))!;
      const intent = step.intent, receipt = step.result!;
      check(ledger.confirm(intent, { ...receipt }));
      check(!ledger.confirm(intent, { ...receipt, key: "another-page" }));
      const change = db.prepare(
        "UPDATE tracking_steps SET intent=? WHERE operation=?",
      );
      for (
        const altered of [
          { ...intent, key: key(entries[0]) },
          { ...intent, serial: entries[0].id },
          { ...intent, prior: { ...intent.prior, bodyHash: "0".repeat(64) } },
          { ...intent, prior: { ...intent.prior, version: receipt.version } },
          { ...intent, investigation: { ...intent.investigation, start: -1 } },
        ]
      ) {
        change.run(JSON.stringify(altered), key(last));
        check(!await restore(last));
        check(!publishedResults().length);
        const count = mock.reads;
        check(!await readInvestigation(ledger, key(last), read));
        check(mock.reads === count);
      }
      for (
        const altered of [
          { ...intent, fingerprint: "0".repeat(64) },
          {
            ...intent,
            investigation: {
              ...intent.investigation,
              end: intent.investigation!.end + 1,
            },
          },
        ]
      ) {
        change.run(JSON.stringify(altered), key(last));
        check(!await restore(last));
      }
      change.run(JSON.stringify(intent), key(last));
      check(!!await restore(last));
      db.prepare("UPDATE operations SET payload=payload||' ' WHERE id=?").run(
        last.id,
      );
      check(!await restore(last));
      db.prepare("UPDATE operations SET payload=?,receipt='wrong' WHERE id=?")
        .run(last.payload, last.id);
      check(!await restore(last));
      db.prepare("UPDATE operations SET receipt=? WHERE id=?").run(
        ledger.investigation(key(last))!.result.receipt,
        last.id,
      );
      check(!!await restore(last));
      db.prepare("UPDATE jobs SET hold='security' WHERE issue=?").run(issue);
      check(!await restore(last));
      let restrictedReads = 0;
      const hidden = snapshot(
        q,
        { id: "viewer", grants: ["view"] },
        undefined,
        undefined,
        {
          scope,
          origin: site.origin,
          ledger,
          canView: () => {
            restrictedReads++;
            return true;
          },
        },
      );
      check(
        hidden.jobs.length === 0 && restrictedReads === 0 &&
          !JSON.stringify(hidden).includes("pageId="),
      );
    } finally {
      db.close();
    }
    check(!await readInvestigation(ledger, key(entries[0]), read));
    check(!await readInvestigation(ledger, key(entries[3]), read));
    check(mock.writes.length === writes);
  } finally {
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("承認を元予約・掲載先・表示内容に固定し、誤った試行と別の根拠を拒否する", async () => {
  const q = new Queue(),
    mock = new TrackingFixture(),
    approvals = new Map<number, InvestigationApproval>();
  try {
    await result(q);
    const [first, second, , last] = notes(q);
    const options = config(q, mock, approvals);
    approvals.set(first.id, approval(first));
    check(investigationReady(first, options));
    check(
      investigationStatus(first, {
        ...options,
        site: { ...site, spaceId: "999" },
      }) === "approval-mismatch",
    );
    approvals.set(second.id, approval(first));
    check(investigationStatus(second, options) === "approval-mismatch");
    const source = JSON.parse(first.payload);
    const original = JSON.parse(source.detail);
    const patch = (detail: object) => ({
      ...first,
      payload: JSON.stringify({ ...source, detail: JSON.stringify(detail) }),
    });
    check(
      investigationStatus(patch({ ...original, attempt: 2 }), options) ===
        "invalid",
    );
    check(
      investigationStatus(
        patch({
          ...original,
          record: { ...original.record, before: "差し替え" },
        }),
        options,
      ) === "approval-mismatch",
    );
    const hidden = patch({
      ...original,
      record: { ...original.record, raw: "excluded-note" },
    });
    check(
      !previewInvestigation(hidden, site, "reviewed").entry.includes(
        "excluded-note",
      ),
    );
    check(investigationStatus(hidden, options) === "approval-mismatch");
    const data = JSON.parse(last.payload);
    const qa = JSON.parse(data.detail);
    for (
      const bad of [
        { actualDigest: "sha256:" + "0".repeat(64) },
        { attempt: 2 },
        { sha: "b".repeat(40) },
        { id: 0 },
        { name: "未登録" },
        { name: "固定" },
      ]
    ) {
      const changed = structuredClone(qa);
      Object.assign(changed.evidence.artifacts[0], bad);
      check(
        investigationStatus({
          ...last,
          payload: JSON.stringify({ ...data, detail: JSON.stringify(changed) }),
        }, options) === "invalid",
      );
    }
    for (const fault of ["missing", "actor", "receipt", "ci", "case"]) {
      const changed = structuredClone(qa);
      const e = changed.evidence;
      if (fault === "missing") e.artifacts.pop();
      if (fault === "actor") e.provenance.verifier = "builder";
      if (fault === "receipt") e.provenance.review = e.provenance.verification;
      if (fault === "ci") e.checks[0].attempt++;
      if (fault === "case") e.provenance.regression = 2;
      check(
        investigationStatus({
          ...last,
          payload: JSON.stringify({ ...data, detail: JSON.stringify(changed) }),
        }, options) === "invalid",
      );
    }
  } finally {
    q.close();
  }
});
