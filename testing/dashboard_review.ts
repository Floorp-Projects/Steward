import { Queue, REPO } from "../queue.ts";
import { opened } from "../demo.ts";
import { type Plan, schedule } from "../actions.ts";
import { recordBaseline, recordProposal } from "../case_record.ts";
import { snapshot } from "../controls.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
  type FormalSources,
} from "../formal_qa.ts";
const issue = 88, sha = "a".repeat(40);
function check(ok: unknown) {
  if (!ok) throw Error("Expected formal review fixture");
}
export async function review(q: Queue) {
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
  check(
    !snapshot(q, { id: "google/fixture", grants: ["view"] }).jobs[0].links
      .length,
  );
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
