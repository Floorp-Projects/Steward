import { assess, type Plan, type Report, schedule } from "./actions.ts";
import { opened } from "./demo.ts";
import { Queue, REPO } from "./queue.ts";

const identity = { sha: "a".repeat(40), runId: 10, attempt: 1 };
const plan: Plan = {
  ...identity,
  enabled: true,
  required: ["build", "test"],
  version: "12",
  build: "42",
  cases: [{ os: "windows", name: "tabs" }, { os: "linux", name: "tabs" }],
  excluded: { macos: "not affected" },
};
const digest = "sha256:" + "b".repeat(64);
const other = "sha256:" + "c".repeat(64);
const report: Report = {
  ...identity,
  repo: REPO,
  mode: "enforce",
  checks: plan.required.map((name) => ({
    name,
    status: "passed",
    sha: plan.sha,
  })),
  artifacts: plan.cases.map((c, i) => ({
    ...identity,
    ...c,
    id: 17 + i,
    digest,
    actualDigest: digest,
    version: plan.version,
    build: plan.build,
    status: "passed",
  })),
  independent: true,
  regression: true,
  resolved: true,
  clear: true,
};
const [win, linux] = report.artifacts;

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
function check(stage: string, r: Partial<Report>, p: Partial<Plan> = {}) {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
    eq(schedule(q, 1, { ...plan, ...p }), true);
    eq(assess(q, 1, { ...report, ...r }), stage);
    eq(q.get(1)?.stage, stage);
  } finally {
    q.close();
  }
}

Deno.test("同一の成果物 ID は複数ケースでも同じハッシュに限る", () => {
  const shared = { ...linux, id: win.id };
  check("qa", {
    artifacts: [win, { ...shared, digest: other, actualDigest: other }],
  });
  check("review", { artifacts: [win, shared] });
});

Deno.test("対象ケースの証跡が重複したら不整合な方だけを捨てて合格させない", () => {
  for (
    const patch of [
      { actualDigest: other },
      { version: "old" },
      { build: "old" },
      { id: 0 },
    ]
  ) {
    const extra = { ...win, ...patch };
    check("qa", { artifacts: [win, extra, linux] });
    check("qa", { artifacts: [extra, win, linux] });
  }
  check("review", {
    artifacts: [win, linux, { ...win, runId: 9, digest: other }],
  });
});

Deno.test("計画の重複ケースと対象 OS の除外指定を検証保留にする", () => {
  check("qa", {}, { cases: [...plan.cases, plan.cases[0]] });
  check("qa", {}, { excluded: { ...plan.excluded, windows: "excluded" } });
});

Deno.test("対象を網羅しても旧証跡・部分結果・独立確認不足は合格不可", () => {
  for (
    const patch of [
      { sha: "f".repeat(40) },
      { runId: 9 },
      { attempt: 2 },
      { status: "partial" },
    ] as const
  ) check("qa", { artifacts: [win, { ...linux, ...patch }] });
  check("qa", { checks: report.checks.slice(1) });
  check("qa", { independent: false });
  check("qa", { mode: "trial" });
  check("qa", { mode: "shadow" });
  check("queued", { checks: [{ ...report.checks[0], status: "failed" }] });
  check("queued", { artifacts: [{ ...win, status: "failed" }] });
  check("review", {});
});

Deno.test("再実行後の旧成功は無視し、追コミット後は必須 CI も再照合", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
    eq(schedule(q, 1, plan), true);
    eq(assess(q, 1, report), "review");
    eq(schedule(q, 1, { ...plan, attempt: 2 }), true);
    eq(assess(q, 1, report), "ignored");
    eq(q.get(1)?.stage, "qa");
    const next = { sha: "d".repeat(40), runId: 11, attempt: 1 };
    eq(q.changeHead(1, plan.sha, next.sha), true);
    eq(schedule(q, 1, { ...plan, ...next }), true);
    eq(assess(q, 1, { ...report, attempt: 2 }), "ignored");
    const latest = {
      ...report,
      ...next,
      artifacts: report.artifacts.map((a) => ({
        ...a,
        ...next,
        id: a.id + 10,
      })),
    };
    eq(assess(q, 1, latest), "qa");
    const checks = report.checks.map((c) => ({ ...c, sha: next.sha }));
    eq(assess(q, 1, { ...latest, checks }), "review");
  } finally {
    q.close();
  }
});
