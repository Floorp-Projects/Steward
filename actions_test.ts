import {
  assess,
  assessArchives,
  type Plan,
  type Report,
  rescheduleCheck,
  schedule,
} from "./actions.ts";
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
function start() {
  const q = new Queue();
  q.receive(opened(1));
  q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
  return q;
}
function check(stage: string, r: Partial<Report>, p: Partial<Plan> = {}) {
  const q = start();
  try {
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
  const q = start();
  try {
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

// Known SHA-256 of "abc". Only the slice is the archive, not the whole buffer.
const archive = {
  ...identity,
  repo: REPO,
  id: win.id,
  bytes: new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4),
  digest:
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};
const shared = {
  ...report,
  artifacts: report.artifacts.map((a) => ({
    ...a,
    id: archive.id,
    digest: archive.digest,
    actualDigest: archive.digest,
  })),
};
const archives = new Map([[archive.id, archive]]);

const checkRuns = {
  build: { runId: 101, attempt: 2 },
  test: { runId: 102, attempt: 1 },
};
const build = { ...report.checks[0], ...checkRuns.build };
const test = { ...report.checks[1], ...checkRuns.test };

Deno.test("同じ SHA の必須 CI 再実行を QA とは別の実行・試行で照合", async () => {
  const old = { ...build, attempt: 1 };
  check("qa", { checks: [build, test] });
  check("qa", { checks: [...report.checks, old] });
  check("qa", { checks: [old, test] }, { checkRuns });
  check("qa", { checks: [{ ...build, runId: 100 }, test] }, { checkRuns });
  check("qa", {}, { checkRuns });
  check("qa", { checks: [build, test] }, {
    checkRuns: { build: checkRuns.build },
  });
  check("queued", { checks: [old, { ...build, status: "failed" }, test] }, {
    checkRuns,
  });
  const q = start();
  try {
    eq(schedule(q, 1, { ...plan, checkRuns }), true);
    const checks = [{ ...old, status: "failed" as const }, build, test];
    eq(await assessArchives(q, 1, { ...shared, checks }, archives), "review");
  } finally {
    q.close();
  }
});

Deno.test("必須 CI 再実行でレビュー待ちを取り消し、更新後の結果だけを採用", () => {
  const q = start();
  const next = { runId: 101, attempt: 3 };
  const update = (run: typeof next) =>
    rescheduleCheck(q, 1, identity, "build", run);
  try {
    eq(schedule(q, 1, { ...plan, checkRuns }), true);
    const passed = { ...report, checks: [build, test] };
    eq(assess(q, 1, passed), "review");
    for (
      const change of [
        checkRuns.build,
        { runId: 100, attempt: 9 },
        { runId: 101, attempt: 1 },
        { runId: 101, attempt: 2.5 },
        { runId: 103, attempt: 0 },
      ]
    ) eq(update(change), false);
    eq(rescheduleCheck(q, 1, identity, "other", next), false);
    eq(
      rescheduleCheck(
        q,
        1,
        { ...identity, sha: "b".repeat(40) },
        "build",
        next,
      ),
      false,
    );
    eq(q.get(1)?.stage, "review");
    eq(update(next), true);
    eq(update(next), false);
    eq(q.get(1)?.stage, "qa");
    eq(q.finish(1, plan.sha), false);
    eq(assess(q, 1, passed), "qa");
    eq(
      assess(q, 1, { ...report, checks: [{ ...build, ...next }, test] }),
      "review",
    );
    const fresh = { runId: 103, attempt: 1 };
    eq(update(fresh), true);
    eq(
      assess(q, 1, {
        ...report,
        checks: [{ ...build, ...fresh, status: "failed" }, test],
      }),
      "queued",
    );
    eq(q.history().filter((h) => h.event === "check-rerun").length, 2);
  } finally {
    q.close();
  }
});

Deno.test("判定と書き込みの間に必須 CI が更新されたら旧計画の結果を破棄", () => {
  const q = start();
  try {
    eq(schedule(q, 1, { ...plan, checkRuns }), true);
    const commit = q.result.bind(q);
    q.result = (...args) => {
      eq(
        rescheduleCheck(q, 1, identity, "build", { runId: 101, attempt: 3 }),
        true,
      );
      return commit(...args);
    };
    eq(assess(q, 1, { ...report, checks: [build, test] }), "ignored");
    eq(q.get(1)?.stage, "qa");
    eq(q.history().some((h) => h.event === "result"), false);
  } finally {
    q.close();
  }
});

Deno.test("自己申告が一致しても対象実行の成果物原本と実測値が揃うまで保留", async () => {
  const q = start();
  try {
    eq(schedule(q, 1, plan), true);
    eq(await assessArchives(q, 1, shared, new Map()), "qa");
    for (
      const patch of [
        { bytes: new Uint8Array([97, 98, 100]) },
        { digest: other },
        { id: 123 },
        { repo: "other" },
        { sha: "c".repeat(40) },
        { runId: 9 },
        { attempt: 2 },
      ]
    ) {
      await assessArchives(
        q,
        1,
        shared,
        new Map([[archive.id, { ...archive, ...patch }]]),
      );
      eq(q.get(1)?.stage, "qa");
    }
    const claimed = shared.artifacts.map((a) => ({
      ...a,
      actualDigest: other,
      bytes: new Uint8Array([0]),
    }));
    eq(
      await assessArchives(q, 1, { ...shared, artifacts: claimed }, archives),
      "review",
    );
    eq(claimed[0].actualDigest, other);
    eq(q.history().some((h) => String(h.detail).includes('"bytes"')), false);
  } finally {
    q.close();
  }
});

Deno.test("ハッシュ実測中の再実行・追コミットでは旧結果を反映しない", async () => {
  for (const change of ["run", "attempt", "sha"]) {
    const q = start();
    try {
      eq(schedule(q, 1, plan), true);
      const pending = assessArchives(q, 1, shared, archives);
      if (change === "sha") {
        eq(q.changeHead(1, plan.sha, "e".repeat(40)), true);
      } else {
        const patch = change === "run" ? { runId: 11 } : { attempt: 2 };
        eq(schedule(q, 1, { ...plan, ...patch }), true);
      }
      eq(await pending, "ignored");
      eq(await assessArchives(q, 1, shared, archives), "ignored");
      eq(q.get(1)?.stage, "qa");
    } finally {
      q.close();
    }
  }
});
const edit = {
  issue: 1,
  delivery: "edit",
  action: "edited",
  state: "open",
  assigned: false,
  updatedAt: "2026-12-01T12:00:00Z",
} as const;

Deno.test("GitHub 編集の確認中も変更要求・head・QA・必須 CI の更新は失効させない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (const change of ["review", "head", "expect", "check"]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      q.receive(opened(1));
      q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
      eq(schedule(q, 1, { ...plan, checkRuns }), true);
      const success = { ...report, checks: [build, test] };
      eq(assess(q, 1, success), "review");
      const notice = () =>
        q.outbox.pending().some((o) =>
          o.target === "discord" && o.event === "result" &&
          JSON.parse(o.payload).job.stage === "review"
        );
      eq(notice(), true);
      eq(q.github.observe(edit), true);
      const count = q.outbox.pending().length;
      const sha = "e".repeat(40);
      const update = () => {
        switch (change) {
          case "review":
            return q.reviewChange(1, 1, plan.sha, "changes-requested", 42);
          case "head":
            return q.changeHead(1, plan.sha, sha);
          case "expect":
            return schedule(q, 1, { ...plan, checkRuns, attempt: 2 });
          default:
            return rescheduleCheck(q, 1, identity, "build", {
              runId: 101,
              attempt: 3,
            });
        }
      };
      eq(update(), true);
      eq(update(), false);
      eq(q.get(1)?.hold, "github-check");
      eq(q.claim(), null);
      eq(q.finish(1, plan.sha), false);
      eq(q.outbox.pending().length < count, true);
      eq(notice(), false);
      q.close();
      q = new Queue(path);
      eq(
        q.github.confirm(1, 1, "normal", { ...edit, author: "User" }),
        change === "review" ? "queued" : "held",
      );
      eq(q.get(1)?.stage, change === "review" ? "queued" : "qa");
      eq(q.get(1)?.sha, change === "head" ? sha : plan.sha);
      eq(
        q.get(1)?.expected,
        change === "expect" ? "10/2" : change === "check" ? "10/1" : null,
      );
      eq(assess(q, 1, success), change === "check" ? "qa" : "ignored");
      eq(q.finish(1, plan.sha), false);
      eq(notice(), false);
      if (change === "check") {
        eq(
          assess(q, 1, { ...report, checks: [{ ...build, attempt: 3 }, test] }),
          "review",
        );
      }
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("同じ SHA の再着手と再起動を挟んでも QA・必須 CI を古い試行へ戻さない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    const send = () =>
      q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
    send();
    eq(schedule(q, 1, { ...plan, attempt: 2, checkRuns }), true);
    eq(
      assess(q, 1, {
        ...report,
        attempt: 2,
        checks: [build, test],
        artifacts: [{ ...win, attempt: 2, status: "failed" }],
      }),
      "queued",
    );
    send();
    q.close();
    q = new Queue(path);
    eq(schedule(q, 1, { ...plan, checkRuns }), false);
    eq(schedule(q, 1, { ...plan, runId: 9, attempt: 4, checkRuns }), false);
    eq(schedule(q, 1, { ...plan, attempt: 3 }), false);
    eq(
      schedule(q, 1, {
        ...plan,
        attempt: 3,
        checkRuns: { ...checkRuns, build: { runId: 101, attempt: 1 } },
      }),
      false,
    );
    eq(q.get(1)?.expected, null);
    eq(schedule(q, 1, { ...plan, attempt: 3, checkRuns }), true);
    eq(
      assess(q, 1, {
        ...report,
        attempt: 3,
        checks: [build, test],
        artifacts: report.artifacts.map((a) => ({ ...a, attempt: 3 })),
      }),
      "review",
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

for (const suspended of [false, true]) {
  Deno.test(`新しい QA の必須 CI が古くても旧合格を無効化し、再起動後に訂正版だけを採用 編集保留=${suspended}`, () => {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      q.receive(opened(1));
      q.release(q.claim()!, "branch", { stage: "qa", sha: plan.sha });
      const prior = { ...plan, checkRuns };
      const success = { ...report, checks: [build, test] };
      eq(schedule(q, 1, prior), true);
      eq(assess(q, 1, success), "review");
      const notice = () =>
        q.outbox.pending().some((o) =>
          o.target === "discord" && o.event === "result" &&
          JSON.parse(o.payload).job.stage === "review"
        );
      eq(notice(), true);
      if (suspended) eq(q.github.observe(edit), true);

      // The scheduler already knows attempt 3 and the new test workflow.
      // Its build snapshot still points to an obsolete execution.
      const latestTest = { ...checkRuns.test, attempt: 4 };
      const stale = {
        ...prior,
        attempt: 3,
        checkRuns: {
          build: { ...checkRuns.build, attempt: 1 },
          test: latestTest,
        },
      };
      eq(schedule(q, 1, stale), false);
      eq(notice(), false);
      const revision = q.revision(1);
      eq(schedule(q, 1, stale), false);
      eq(q.revision(1), revision);
      eq(q.finish(1, plan.sha), false);
      eq(q.plan(1, "10/3"), undefined);
      eq(assess(q, 1, success), "ignored");
      eq(
        rescheduleCheck(q, 1, identity, "build", {
          runId: 101,
          attempt: 5,
        }),
        false,
      );
      q.close();
      q = new Queue(path);
      eq(schedule(q, 1, { ...prior, attempt: 2 }), false);
      eq(schedule(q, 1, { ...prior, attempt: 3 }), false);
      const fixed = { ...stale, checkRuns: { ...checkRuns, test: latestTest } };
      eq(schedule(q, 1, { ...fixed, required: ["test"] }), false);
      eq(q.revision(1), revision);
      if (suspended) {
        eq(q.get(1)?.hold, "github-check");
        eq(
          q.github.confirm(1, 1, "normal", { ...edit, author: "User" }),
          "held",
        );
      }
      eq(q.get(1)?.stage, "qa");
      eq(q.get(1)?.expected, null);
      eq(q.get(1)?.reason, "required CI schedule incomplete");
      eq(q.finish(1, plan.sha), false);
      eq(notice(), false);
      eq(schedule(q, 1, fixed), true);
      eq(schedule(q, 1, fixed), false);
      eq(q.get(1)?.expected, "10/3");
      eq(q.get(1)?.reason, null);
      eq(
        assess(q, 1, {
          ...success,
          attempt: 3,
          checks: [build, { ...test, ...latestTest }],
          artifacts: report.artifacts.map((a) => ({ ...a, attempt: 3 })),
        }),
        "review",
      );
      eq(notice(), true);
      eq(schedule(q, 1, stale), false);
      eq(q.get(1)?.stage, "review");
      eq(notice(), true);
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  });
}

Deno.test("必須 CI の欠落で保留した実行より新しい正常な予約を優先し、後着の旧訂正を拒否", () => {
  const q = start();
  try {
    eq(schedule(q, 1, { ...plan, checkRuns }), true);
    eq(assess(q, 1, { ...report, checks: [build, test] }), "review");
    eq(q.github.observe(edit), true);
    eq(schedule(q, 1, { ...plan, runId: 12 }), false);
    eq(schedule(q, 1, { ...plan, runId: 11, checkRuns }), false);
    eq(schedule(q, 1, { ...plan, runId: 13, checkRuns }), true);
    eq(schedule(q, 1, { ...plan, runId: 12, checkRuns }), false);
    eq(q.github.confirm(1, 1, "normal", { ...edit, author: "User" }), "held");
    eq(q.get(1)?.expected, "13/1");
    eq(q.finish(1, plan.sha), false);
  } finally {
    q.close();
  }
});
