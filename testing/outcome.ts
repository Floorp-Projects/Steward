import { type Plan, schedule } from "../actions.ts";
import { recordBaseline, recordProposal } from "../case_record.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
  type FormalSources,
} from "../formal_qa.ts";
import { confirmHumanMerge } from "../github_merge.ts";
import { type Queue, REPO } from "../queue.ts";

// Real QA and merge transitions, with entirely synthetic external facts.
export async function mergeRepair(q: Queue, issue: number, mergedAt: string) {
  const current = q.get(issue)!;
  if (
    current.stage === "closed" &&
    !q.reopen(issue, "retry/" + current.attempt, "new observation")
  ) throw Error("reopen");
  const job = q.claim();
  if (job?.issue !== issue) throw Error("wrong claim");
  const run = {
    sha: job.attempt.toString(16).padStart(40, "a"),
    runId: 1000 + job.attempt,
    attempt: 1,
  };
  const build = { version: "12", build: "42" };
  const ci = { runId: 3000 + job.attempt, attempt: 2 };
  const plan: Plan = {
    ...run,
    ...build,
    enabled: true,
    required: ["build"],
    checkRuns: { build: ci },
    cases: [{ os: "windows", name: "tabs" }],
    excluded: { linux: "Windows only", macos: "Windows only" },
  };
  if (
    !recordBaseline(q, job, {
      os: "windows",
      version: "12",
      steps: ["open", "restore"],
      actual: "lost",
      expected: "preserve",
      impact: "tab restore",
      reproduced: true,
      before: "lost",
      criteria: ["preserved"],
    }) ||
    !recordProposal(q, job, {
      cause: "reset",
      approaches: [{
        plan: "restore later",
        accepted: true,
        reason: "timing",
        decidedBy: "operator",
      }],
      fix: "restore later",
      after: "preserved",
      risks: "order",
      sha: run.sha,
      regression: "_qa/tabs.yaml",
    })
  ) throw Error("case records");
  q.release(job, "branch", { stage: "qa", sha: run.sha }, "exited");
  if (!schedule(q, issue, plan)) throw Error("schedule");
  const digest =
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const facts: FormalFacts = {
    change: {
      repo: REPO,
      issue,
      pr: 900 + job.attempt,
      sha: run.sha,
      base: "b".repeat(40),
      diffDigest: "sha256:" + "c".repeat(64),
      implementers: ["builder"],
    },
    checks: [{
      repo: REPO,
      sha: run.sha,
      name: "build",
      ...ci,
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
  const context = (await formalContext(q, issue, facts))!.digest;
  const finding = { outcome: "passed", caseIndex: 0 } as const;
  const sources: FormalSources = {
    change: () => Promise.resolve(facts.change),
    requiredChecks: () => Promise.resolve(facts.checks),
    latestQA: () => Promise.resolve(facts.qa),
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
        verdict: "approved",
        unresolvedMajor: 0,
      }),
    archive: (id) =>
      Promise.resolve({
        ...run,
        repo: REPO,
        id,
        digest,
        bytes: new TextEncoder().encode("abc"),
      }),
  };
  if (await assessFormalQA(q, issue, sources) !== "review") {
    throw Error("formal QA");
  }
  const repo = { full_name: REPO }, commit = "d".repeat(40);
  const pull = {
    number: facts.change.pr,
    state: "closed",
    draft: false,
    merged: true,
    merged_by: { type: "User", id: 6 },
    merged_at: mergedAt,
    merge_commit_sha: commit,
    base: { ref: "stable", repo },
    head: { ref: "steward/" + issue, sha: run.sha, repo },
  };
  const ancestry = {
    sha: commit,
    parents: [{ sha: facts.change.base }, { sha: run.sha }],
  };
  const confirmed = await confirmHumanMerge(
    q,
    issue,
    "ja",
    {
      targetBranch: "stable",
      authority: (id) => Promise.resolve(id === 6 ? "approval-23" : null),
    },
    sources,
    new AbortController().signal,
    (input, init) => {
      const url = String(input);
      if (init?.method !== "GET") throw Error("write");
      if (url.endsWith("/pulls/" + pull.number)) {
        return Promise.resolve(
          Response.json(pull),
        );
      }
      if (url.endsWith("/git/commits/" + commit)) {
        return Promise.resolve(
          Response.json(ancestry),
        );
      }
      throw Error("unexpected read");
    },
  );
  if (!confirmed) throw Error("human merge");
  return q.revision(issue);
}
