import { createHash } from "node:crypto";
import { reviewFormalPage } from "./formal_monitor.ts";
import type { Plan } from "./actions.ts";
import {
  type FormalInputs,
  formalSources,
  syncFormalPlan,
} from "./formal_sources.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
  type FormalSources,
} from "./formal_qa.ts";
import { confirmHumanMerge } from "./github_merge.ts";
import { runRoleFlow } from "./role_flow.ts";
import {
  driverFixture,
  evidence,
  modelOutput,
} from "./testing/role_fixture.ts";
import { opened } from "./demo.ts";
import { receiver } from "./github.ts";
import { reviewIntake } from "./review_intake.ts";
import { MockServices } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import { MockGVisor } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("受入07（合成）署名付き受付から QA・マージ確認・Close・再発まで同一案件を追跡", async () => {
  const issue = 900003, host = new MockGVisor();
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const body = new TextEncoder().encode(
    JSON.stringify({
      ...opened(issue),
      installation: { id: 7 },
      issue: {
        ...opened(issue).issue,
        updated_at: "2026-12-10T12:00:00Z",
        assignees: [],
      },
    }),
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
    .toHex();
  const send = (q: Queue) =>
    receiver(q, key, 7)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-event": "issues",
          "x-github-delivery": "synthetic-07",
          "x-hub-signature-256": "sha256=" + sig,
        },
      }),
    );
  const run = { sha: "a".repeat(40), runId: 71, attempt: 1 };
  const build = { version: "12", build: "42" };
  const plan: Plan = {
    ...run,
    ...build,
    enabled: true,
    required: ["build"],
    checkRuns: { build: { runId: 701, attempt: 2 } },
    cases: [{ os: "windows", name: "tabs" }],
    excluded: { linux: "Windows only", macos: "Windows only" },
  };
  const digest =
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const facts: FormalFacts = {
    change: {
      repo: REPO,
      issue,
      pr: 98,
      sha: run.sha,
      base: "b".repeat(40),
      diffDigest: "sha256:" + "c".repeat(64),
      implementers: ["builder"],
    },
    checks: [{
      repo: REPO,
      sha: run.sha,
      name: "build",
      runId: 701,
      attempt: 2,
      status: "passed",
    }],
    qa: {
      repo: REPO,
      issue,
      plan,
      mode: "enforce",
      conclusion: "passed",
      artifacts: [{
        ...run,
        ...build,
        ...plan.cases[0],
        id: 9,
        digest,
        status: "passed",
      }],
    },
  };
  const archives = new Map([[9, {
    ...run,
    repo: REPO,
    id: 9,
    digest,
    bytes: new TextEncoder().encode("abc"),
  }]]);
  Deno.mkdirSync(".test", { recursive: true });
  const local = Deno.makeTempFileSync({ dir: ".test" });
  const remote = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(local), mock = new MockServices(remote);
  try {
    const supervisor = new Supervisor(q, host);
    eq((await send(q)).status, 202);
    eq(supervisor.tick({ quotaAvailable: true }), "idle");
    eq(q.outbox.pending().length, 0);
    let calls = 0;
    const read: typeof fetch = () => {
      calls++;
      return Promise.resolve(Response.json({
        number: issue,
        repository_url: "https://api.github.com/repos/" + REPO,
        updated_at: "2026-12-10T12:00:00Z",
        state: "open",
        title: "fixture-only",
        body: null,
        user: { id: 123, type: "User" },
        assignees: [],
      }));
    };
    const reviewInput = await reviewIntake(q, ["inspect", String(issue)], read);
    if (!reviewInput.ok || !("ref" in reviewInput)) {
      throw Error("Missing intake review");
    }
    eq(supervisor.tick({ quotaAvailable: true }), "idle");
    const classified = await reviewIntake(q, ["accept", reviewInput.ref], read);
    if (!classified.ok || !("result" in classified)) {
      throw Error("Review failed");
    }
    eq(classified.result, "queued");
    eq(calls, 2);
    eq(supervisor.tick({ quotaAvailable: true }), "started");
    eq(host.active?.id, issue + "/1");
    const job = q.get(issue)!;
    const baseline = {
      os: "windows",
      version: "12",
      steps: ["open synthetic tab", "restore"],
      actual: "selection lost",
      expected: "preserve selection",
      impact: "tab restore",
      reproduced: true,
      before: "selection lost before change",
      criteria: ["restored tab is selected"],
    };
    const proposal = {
      cause: "selection reset on restore",
      approaches: [{
        plan: "defer selection",
        accepted: true,
        reason: "internal rationale",
        decidedBy: "internal decision maker",
      }],
      fix: "restore selection last",
      after: "selection preserved",
      risks: "restore order on restart",
      sha: run.sha,
      regression: "_qa/tabs.yaml",
    };
    const { driver, openedRoles } = driverFixture();
    driver.checkpoint = "branch";
    driver.inspect = (request) => {
      const inspect = () => {
        const result = evidence(request);
        switch (result.outcome) {
          case "investigated":
            return { ...result, baseline };
          case "changed":
            return { ...result, sha: run.sha };
          case "verified":
            return { ...result, passed: baseline.criteria };
          case "approved":
            return { ...result, proposal };
          default:
            return result;
        }
      };
      return Promise.resolve(inspect());
    };
    eq(await runRoleFlow(q, supervisor.worker, job, driver), "qa");
    eq(openedRoles.join(), "triage,investigate,implement,verify,review");
    eq(new Set(q.sessions().map((s) => s.session)).size, 5);
    eq(q.roles.observations(job).map((o) => o.role).join(), openedRoles.join());
    eq(JSON.stringify(q.history()).includes(modelOutput), false);
    eq(host.active, undefined);
    const signal = new AbortController().signal;
    const yaml = new TextEncoder().encode("name: tabs\nplatforms: [windows]\n");
    const sourceDigest = "sha256:" +
      new Uint8Array(await crypto.subtle.digest("SHA-256", yaml)).toHex();
    let context = "";
    const finding = { outcome: "passed", caseIndex: 0 } as const;
    let mergedState = false;
    const sweep = () =>
      reviewFormalPage(q, { inputs, limit: 1, timeoutMs: 2000 }, signal);
    const inputs: FormalInputs = {
      pullState: () =>
        Promise.resolve({
          ...facts.change,
          complete: true,
          status: mergedState ? "merged" : "clear",
        }),
      change: () => Promise.resolve(facts.change),
      definition: () =>
        Promise.resolve({
          ...facts.change,
          ...build,
          revision: "approved-1",
          enabled: true,
          qa: { authority: "qa", workflow: "tabs" },
          checks: [{ name: "build", authority: "ci", workflow: "build" }],
          cases: [{
            ...plan.cases[0],
            source: proposal.regression,
            sourceDigest,
          }],
          excluded: plan.excluded,
          criteria: [{ criterion: baseline.criteria[0], caseIndex: 0 }],
          regression: { reference: proposal.regression, caseIndex: 0 },
        }),
      caseFile: (ref) => {
        eq(ref.path, proposal.regression);
        eq(ref.sha, run.sha);
        return Promise.resolve({ ...ref, bytes: yaml });
      },
      runs: (selector) => {
        const execution = selector.check === null
          ? run
          : plan.checkRuns!.build!;
        return Promise.resolve({
          complete: true,
          executions: [{
            ...selector,
            ...execution,
            mode: "enforce",
            status: "passed",
          }],
        });
      },
      results: (r) => Promise.resolve({ ...r, artifacts: facts.qa.artifacts }),
      index: (r) =>
        Promise.resolve({
          ...r,
          entries: [{ ...build, id: 9, digest, cases: plan.cases }],
        }),
      original: (r, id) => {
        const archive = archives.get(id);
        return Promise.resolve(archive ? { ...r, ...build, ...archive } : null);
      },
      verification: () =>
        Promise.resolve({
          id: "verify-1",
          actor: "validator",
          context,
          criteria: [finding],
          regression: finding,
        }),
      review: () =>
        Promise.resolve({
          id: "review-1",
          actor: "reviewer",
          context,
          unresolvedMajor: 0,
          verdict: "approved",
        }),
    };
    mock.loseReply = "github";
    q.outbox.drain(mock);
    eq(q.outbox.pending()[0]?.uncertain, true);
    eq((await sweep()).unavailable, 1);
    eq(q.get(issue)?.expected, null);

    q.close();
    mock.close();
    q = new Queue(local);
    mock = new MockServices(remote);
    eq((await send(q)).status, 204);
    eq(q.awaitingClassification().length, 0);
    eq((await sweep()).unavailable, 1);
    // Simulate a PR receipt only for the previously committed operation.
    // No write is allowed to replace the lookup after the process restart.
    q.outbox.drain({
      apply: (key, op) => {
        if (op.target === "github" && op.event === "qa") {
          throw Error("Unexpected PR replay");
        }
        return mock.apply(key, op);
      },
      lookup: (key, op) => {
        const result = mock.lookup(key, op);
        if (
          result.kind !== "confirmed" || op.target !== "github" ||
          op.event !== "qa"
        ) return result;
        const effect = mock.effects().find((e) => e.key === key);
        const recorded = JSON.parse(String(effect?.body));
        eq(recorded.sha, run.sha);
        eq(recorded.action, "upsert-pr");
        return {
          kind: "confirmed",
          receipt: JSON.stringify({
            repo: REPO,
            issue,
            id: op.id,
            number: facts.change.pr,
            sha: recorded.sha,
            head: recorded.branch,
            digest: createHash("sha256").update(String(effect!.body)).digest(
              "hex",
            ),
          }),
        };
      },
    });
    const pinned = {
      pr: facts.change.pr,
      sha: run.sha,
      attempt: job.attempt,
      modeRevision: q.modeRevision(),
    };
    eq(await syncFormalPlan(q, issue, inputs, signal, pinned), "scheduled");
    const scheduled = q.plan(issue, "71/1") as Plan;
    eq(!!scheduled.definitionDigest, true);
    facts.qa.plan = { ...plan, definitionDigest: scheduled.definitionDigest };
    eq(await syncFormalPlan(q, issue, inputs, signal, pinned), "current");
    q.outbox.drain(mock);
    eq(q.outbox.pending().length, 0);
    eq(q.finish(issue, run.sha), false);
    context = (await formalContext(q, issue, facts))!.digest;
    let sources = formalSources(q, issue, inputs, signal, pinned);
    eq((await sweep()).review, 1);
    eq(await assessFormalQA(q, issue, sources), "ignored");
    q.outbox.drain(mock);
    const review = mock.effects().find((e) =>
      e.ref === "discord/" + issue && e.event === "result"
    );
    eq(JSON.parse(String(review?.body)).job.stage, "review");
    eq(mock.effects().some((e) => e.event === "closed"), false);
    eq(q.finish(issue, "b".repeat(40)), false);

    // A bare SHA cannot close a formal review, even across a restart.
    eq(q.finish(issue, run.sha), false);
    q.close();
    q = new Queue(local);
    mergedState = true;
    sources = formalSources(q, issue, inputs, signal, {
      ...pinned,
      merged: true,
      modeRevision: q.modeRevision(),
    });
    const repo = { full_name: REPO };
    const merged = {
      number: facts.change.pr,
      state: "closed",
      draft: false,
      merged: true,
      merged_by: { type: "User", id: 6 },
      merged_at: "2026-01-01T12:00:00Z",
      merge_commit_sha: "d".repeat(40),
      base: { ref: "stable", repo },
      head: { ref: "steward/" + issue, sha: run.sha, repo },
    };
    const ancestry = {
      sha: merged.merge_commit_sha,
      parents: [{ sha: facts.change.base }, { sha: run.sha }],
    };
    let mergeStop = new AbortController();
    const confirm = (
      data: unknown,
      check: FormalSources = formalSources(q, issue, inputs, signal, {
        ...pinned,
        merged: true,
        modeRevision: q.modeRevision(),
      }),
      commit: unknown = ancestry,
    ) =>
      confirmHumanMerge(
        q,
        issue,
        "ja",
        {
          targetBranch: "stable",
          authority: (id) => Promise.resolve(id === 6 ? "approved-23" : null),
        },
        check,
        mergeStop.signal,
        (input, init) => {
          eq(init?.method, "GET");
          if (
            String(input) ===
              "https://api.github.com/repos/" + REPO + "/git/commits/" +
                merged.merge_commit_sha
          ) {
            return Promise.resolve(Response.json(commit));
          }
          eq(
            String(input),
            "https://api.github.com/repos/" + REPO + "/pulls/98",
          );
          return Promise.resolve(Response.json(data));
        },
      );
    for (
      const patch of [
        { number: 99 },
        { merged: false },
        { draft: true },
        { state: "open" },
        { merged_at: null },
        { merged_by: { type: "Bot", id: 6 } },
        { merged_by: { type: "User", id: 7 } },
        { base: { ...merged.base, ref: "other" } },
        { head: { ...merged.head, repo: { full_name: "wrong" } } },
        { head: { ...merged.head, sha: "e".repeat(40) } },
        { head: { ...merged.head, ref: "steward/2" } },
        { merge_commit_sha: null },
      ]
    ) eq(await confirm({ ...merged, ...patch }), false);
    for (
      const commit of [
        { ...ancestry, sha: "f".repeat(40) },
        { ...ancestry, parents: ancestry.parents.slice(0, 1) },
        {
          ...ancestry,
          parents: [{ sha: "c".repeat(40) }, ancestry.parents[1]],
        },
        {
          ...ancestry,
          parents: [ancestry.parents[0], { sha: "d".repeat(40) }],
        },
        { ...ancestry, parents: ancestry.parents.toReversed() },
      ]
    ) eq(await confirm(merged, sources, commit), false);
    eq(
      await confirm(merged, {
        ...sources,
        review: () => Promise.resolve(null),
      }),
      false,
    );
    eq(
      await confirm(merged, {
        ...sources,
        requiredChecks: () =>
          Promise.resolve([{ ...facts.checks[0], attempt: 3 }]),
      }),
      false,
    );
    eq(
      await confirm(merged, {
        ...sources,
        verification: () => {
          q.requestMode("emergency");
          q.requestMode("running");
          return sources.verification(issue);
        },
      }),
      false,
    );
    eq(q.get(issue)?.stage, "review");
    eq(q.outbox.pending().length, 0);
    const finish = q.finish.bind(q);
    q.finish = (...args) => {
      mergeStop.abort();
      return finish(...args);
    };
    eq(await confirm(merged), false);
    eq(mergeStop.signal.aborted, true);
    eq(q.get(issue)?.stage, "review");
    eq(q.outbox.pending().length, 0);
    q.finish = finish;
    mergeStop = new AbortController();
    eq(await confirm(merged), true);
    eq(await confirm(merged), false);
    const record = JSON.parse(String(q.history().at(-1)?.detail));
    eq(record.confirmation.commit, merged.merge_commit_sha);
    eq(record.confirmation.parents.join(), facts.change.base + "," + run.sha);
    eq(record.confirmation.authority, "approved-23");
    eq(record.confirmation.pr, facts.change.pr);
    eq(q.finish(issue, run.sha), false);
    eq(q.get(issue)?.stage, "closed");
    q.outbox.drain(mock);
    eq(q.reopen(issue, "regression-1", "recurred"), true);
    eq(q.reopen(issue, "regression-1", "recurred"), false);
    eq(q.claimCandidate(), null);
    q.outbox.drain(mock);
    eq(new Supervisor(q, host).tick({ quotaAvailable: true }), "started");
    eq(host.active?.id, issue + "/2");
    eq(q.list().length, 1);
    eq(q.get(issue)?.checkpoint, "branch");
    q.outbox.drain(mock);
    eq(q.outbox.pending().length, 0);

    const events =
      "opened,claimed,session,session,baseline,session,session,session,proposal,qa,expect,result,closed,reopened,claimed";
    eq(q.history().map((h) => h.event).join(), events);
    const effects = mock.effects();
    eq(JSON.stringify(effects).includes(modelOutput), false);
    const posts = (target: string) =>
      effects.filter((e) => e.ref === target + "/" + issue);
    for (const target of ["jira", "confluence", "discord"]) {
      eq(
        posts(target).map((e) => e.event).join(),
        target === "discord"
          ? events.replace(",baseline", "").replace(",proposal", "")
          : events,
      );
    }
    const pr = JSON.parse(String(posts("github")[0].body));
    eq(pr.summary.before, "selection lost before change");
    eq(pr.summary.after, "selection preserved");
    eq(pr.summary.risks, "restore order on restart");
    eq(pr.sha, run.sha);
    const notice = String(posts("github")[1].body);
    eq(notice.includes("リリースは未確認"), true);
    eq(notice.includes("approved-23"), false);
    eq(JSON.stringify(pr).includes("internal"), false);
    for (const target of ["jira", "confluence"]) {
      const records = posts(target).filter((e) => e.event === "proposal");
      eq(records.length, 1);
      eq(String(records[0].body).includes("internal rationale"), true);
    }
    eq(
      posts("github").map((e) => JSON.parse(String(e.body)).action).join(),
      "upsert-pr,close,reopen",
    );
    eq(mock.objects().length, 4);
    eq(mock.receipts().length, effects.length);
  } finally {
    q.close();
    mock.close();
    Deno.removeSync(local);
    Deno.removeSync(remote);
  }
});
