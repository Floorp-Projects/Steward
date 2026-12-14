import {
  type Archive,
  type Plan,
  rescheduleCheck,
  schedule,
} from "./actions.ts";
import { recordBaseline, recordProposal } from "./case_record.ts";
import { opened } from "./demo.ts";
import {
  assessFormalQA,
  formalContext,
  type FormalFacts,
  type FormalSources,
  type Review,
  type Verification,
} from "./formal_qa.ts";
import { Queue, REPO } from "./queue.ts";

const issue = 810;
const run = { sha: "a".repeat(40), runId: 8, attempt: 1 };
const digest =
  "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const archive: Archive = {
  ...run,
  repo: REPO,
  id: 27,
  digest,
  bytes: new TextEncoder().encode("abc"),
};
const ci = { runId: 90, attempt: 3 };

function check(value: unknown): asserts value {
  if (!value) throw Error("Formal QA assertion failed");
}

function start(q: Queue, criteria = ["selected", "visible"]) {
  check(q.receive(opened(issue)));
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
    criteria,
  }));
  check(recordProposal(q, job, {
    cause: "selection",
    approaches: [
      {
        plan: "restore",
        accepted: true,
        reason: "consistent",
        decidedBy: "local",
      },
    ],
    fix: "restore selection",
    after: "visible",
    risks: "order",
    sha: run.sha,
    regression: "_qa/tabs.yaml",
  }));
  q.release(job, "synthetic", { stage: "qa", sha: run.sha });
}

function plan(): Plan {
  return {
    ...run,
    enabled: true,
    version: "12",
    build: "42",
    required: ["build"],
    checkRuns: { build: { ...ci } },
    cases: [{ os: "windows", name: "restore" }, {
      os: "windows",
      name: "regression",
    }],
    excluded: { macos: "not affected", linux: "not affected" },
  };
}

async function fixture(q: Queue, p = plan()) {
  start(q);
  check(schedule(q, issue, p));
  const facts: FormalFacts = {
    change: {
      repo: REPO,
      issue,
      pr: 24,
      sha: run.sha,
      base: "b".repeat(40),
      diffDigest: "sha256:" + "c".repeat(64),
      implementers: ["author", "coauthor"],
    },
    qa: {
      repo: REPO,
      issue,
      mode: "enforce",
      conclusion: "passed",
      plan: p,
      artifacts: p.cases.map((c) => ({
        ...run,
        ...c,
        id: 27,
        digest,
        version: "12",
        build: "42",
        status: "passed",
      })),
    },
    checks: [{
      ...ci,
      repo: REPO,
      name: "build",
      sha: run.sha,
      status: "passed",
    }],
  };
  const context = (await formalContext(q, issue, facts))!.digest;
  const verify: Verification = {
    context,
    id: "verification-1",
    actor: "verifier",
    criteria: [{ caseIndex: 0, outcome: "passed" }, {
      caseIndex: 0,
      outcome: "passed",
    }],
    regression: { caseIndex: 1, outcome: "passed" },
  };
  const review: Review = {
    context,
    id: "review-1",
    actor: "reviewer",
    verdict: "approved",
    unresolvedMajor: 0,
  };
  const sources: FormalSources = {
    change: () => Promise.resolve(facts.change),
    latestQA: () => Promise.resolve(facts.qa),
    requiredChecks: () => Promise.resolve(facts.checks),
    verification: () => Promise.resolve(verify),
    review: () => Promise.resolve(review),
    archive: () => Promise.resolve(archive),
  };
  return { q, facts, sources, verify, review };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function scenario(
  change: (f: Fixture) => void,
  expected: string,
  p = plan(),
) {
  const q = new Queue();
  try {
    const f = await fixture(q, p);
    change(f);
    const result = await assessFormalQA(q, issue, f.sources);
    if (result !== expected) {
      throw Error("Expected " + expected + ", got " + result);
    }
    check(q.get(issue)?.stage === (expected === "ignored" ? "qa" : expected));
    if (expected !== "review") check(!q.finish(issue, run.sha));
  } finally {
    q.close();
  }
}

Deno.test("正式 QA は独立した原本を一度実測し、判断者・差分・条件対応を再起動後も辿れる", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const { sources, verify } = await fixture(q);
    let downloads = 0;
    sources.archive = (id) => {
      downloads++;
      return Promise.resolve(id === archive.id ? archive : null);
    };
    check(await assessFormalQA(q, issue, sources) === "review");
    q.close();
    q = new Queue(path);
    check(await assessFormalQA(q, issue, sources) === "ignored");
    check(downloads === 1);
    const results = q.history().filter((h) => h.event === "result");
    check(results.length === 1);
    const evidence = JSON.parse(String(results[0].detail)).evidence;
    const proof = evidence.provenance;
    check(proof.verifier === "verifier" && proof.reviewer === "reviewer");
    check(proof.context === verify.context && proof.verification === verify.id);
    check(proof.criteria.join(",") === "0,0" && proof.regression === 1);
    check(proof.implementers.join(",") === "author,coauthor");
    check(evidence.artifacts[0].actualDigest === digest);
    check(!String(results[0].detail).includes('"bytes"'));
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("正式 QA では旧集約、対象違い、試行不足、非正式な実行で合格にしない", async () => {
  for (
    const p of [
      { ...plan(), checkRuns: undefined },
      { ...plan(), enabled: false },
      { ...plan(), required: ["build", "build"] },
      { ...plan(), required: ["test", "build"] },
    ]
  ) await scenario(() => {}, "qa", p);
  const cases: ((f: Fixture) => void)[] = [
    ({ facts }) => facts.qa.mode = "shadow",
    ({ facts }) => facts.qa.mode = "trial",
    ({ facts }) => facts.qa.issue++,
    ({ facts }) => facts.qa.plan.attempt++,
    ({ facts }) => facts.change.issue++,
    ({ facts }) => facts.change.repo = "other",
    ({ facts }) => facts.checks[0].attempt--,
    ({ facts }) => facts.checks[0].repo = "other",
    ({ facts }) => facts.checks.push(facts.checks[0]),
    ({ facts }) => facts.checks.splice(0),
    ({ facts }) => {
      Reflect.deleteProperty(facts.checks[0], "runId");
    },
    ({ facts }) => facts.qa.artifacts[0].runId++,
    ({ sources }) => sources.archive = () => Promise.resolve(null),
    ({ sources }) =>
      sources.archive = () =>
        Promise.resolve({ ...archive, bytes: new Uint8Array([1]) }),
    ({ sources }) =>
      sources.archive = () => Promise.reject(Error("unavailable")),
  ];
  for (const change of cases) await scenario(change, "qa");
});

Deno.test("検証とレビューが同じ担当でも役割別の独立した実行記録なら受け付ける", async () => {
  await scenario(({ verify, review }) => {
    review.actor = verify.actor;
  }, "review");
});

Deno.test("判断記録が最新でも正式な完了・対象差分・全必須 CI の確証が必要", async () => {
  const changes: ((f: FormalFacts) => void)[] = [
    (f) => f.qa.conclusion = "pending",
    (f) => f.qa.mode = "shadow",
    (f) => f.qa.plan.runId++,
    (f) => f.qa.artifacts.pop(),
    (f) => f.change.diffDigest = "",
    (f) => f.change.implementers.splice(0),
    (f) => f.checks[0].attempt--,
    (f) => f.checks[0].status = "pending",
    (f) => f.checks[0].repo = "other",
  ];
  for (const change of changes) {
    const q = new Queue();
    try {
      const { facts, sources, verify, review } = await fixture(q);
      change(facts);
      const revised = await formalContext(q, issue, facts);
      check(revised);
      verify.context = revised.digest;
      review.context = revised.digest;
      check(await assessFormalQA(q, issue, sources) === "qa");
      check(q.get(issue)?.stage === "qa");
    } finally {
      q.close();
    }
  }
});

Deno.test("正式 QA は自己申告や実装者本人、差分・条件・回帰確認の欠落、重大な指摘を保留", async () => {
  const cases: ((f: Fixture) => void)[] = [
    ({ sources, facts }) => {
      Object.assign(facts.qa, {
        independent: true,
        resolved: true,
        regression: true,
        clear: true,
      });
      sources.review = () => Promise.resolve(null);
      sources.verification = () => Promise.resolve(null);
    },
    ({ verify }) => verify.actor = "coauthor",
    ({ review }) => review.actor = "author",
    ({ review, verify }) => review.id = verify.id,
    ({ review }) => review.verdict = "changes_requested",
    ({ review }) => review.unresolvedMajor = 1,
    ({ facts }) => facts.change.diffDigest = "sha256:" + "d".repeat(64),
    ({ verify }) => verify.criteria.pop(),
    ({ verify }) => verify.criteria[0].caseIndex = 99,
    ({ verify }) => verify.criteria[0].outcome = "failed",
    ({ verify }) => verify.regression.outcome = "pending",
    ({ review }) => review.context = "outdated",
    ({ verify }) => verify.context = "outdated",
  ];
  for (const change of cases) await scenario(change, "qa");
});

Deno.test("同じ SHA・実行でも受入条件が異なれば以前の検証とレビューは無効", async () => {
  const first = new Queue(), second = new Queue();
  try {
    const { sources } = await fixture(first);
    start(second, ["changed", "visible"]);
    check(schedule(second, issue, plan()));
    check(await assessFormalQA(second, issue, sources) === "qa");
  } finally {
    first.close();
    second.close();
  }
});

Deno.test("正式 QA と必須 CI の確定した失敗は独立レビューを待たず再修正へ進める", async () => {
  await scenario(({ facts, sources }) => {
    facts.checks[0].status = "failed";
    sources.review = () => Promise.resolve(null);
  }, "queued");
  await scenario(({ facts, sources }) => {
    facts.qa.artifacts[0].status = "failed";
    facts.qa.conclusion = "failed";
    sources.verification = () => Promise.resolve(null);
  }, "queued");
});

Deno.test("原本の収集中に外部のレビュー、差分、実行、CI が変われば合格を保存しない", async () => {
  const changes: ((f: Fixture) => void)[] = [
    ({ review }) => review.verdict = "changes_requested",
    ({ facts }) => facts.change.base = "d".repeat(40),
    ({ facts }) => facts.qa.plan.attempt++,
    ({ facts }) => facts.checks[0].attempt++,
    ({ verify }) => verify.criteria[0].outcome = "failed",
  ];
  for (const change of changes) {
    await scenario((f) => {
      f.sources.archive = () => {
        change(f);
        return Promise.resolve(archive);
      };
    }, "ignored");
  }
});

Deno.test("正式 QA の最終照合中も案件の変更、再実行、緊急停止を結果と同時に確認", async () => {
  const changes: ((q: Queue) => boolean)[] = [
    (q) => q.changeHead(issue, run.sha, "e".repeat(40)),
    (q) => rescheduleCheck(q, issue, run, "build", { ...ci, attempt: 4 }),
    (q) => q.requestMode("emergency"),
    (q) => q.requestMode("emergency") && q.requestMode("running"),
    (q) => q.rank(issue, 2, "human priority", "human"),
  ];
  for (const change of changes) {
    await scenario(({ q, sources, review }) => {
      let calls = 0;
      sources.review = () => {
        if (++calls === 2) {
          if (!change(q)) throw Error("Expected change");
        }
        return Promise.resolve(review);
      };
    }, "ignored");
  }
});
