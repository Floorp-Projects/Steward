import { Queue } from "./queue.ts";
import { opened, sample } from "./demo.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + " got " + a);
}
function check(name: string, fn: (q: Queue) => void) {
  Deno.test(name, () => {
    const q = new Queue();
    try {
      fn(q);
    } finally {
      q.close();
    }
  });
}
function submit(q: Queue) {
  q.receive(opened(1));
  q.release(q.claim()!, "branch/1", { stage: "qa", sha: sample.sha });
  q.expect(1, sample.sha, sample.run);
}
check("受付は Floorp の opened のみ。再送と PR を除外", (q) => {
  for (
    const e of [null, {}, opened(0), { ...opened(1), action: "edited" }, {
      ...opened(1),
      repository: { full_name: "other" },
    }, { ...opened(1), issue: { ...opened(1).issue, pull_request: {} } }]
  ) eq(q.receive(e), false);
  eq(q.receive(opened(1)), true);
  eq(q.receive(opened(1)), false);
  eq(q.history().length, 1);
});
check("新規を優先し人間の指定を保持", (q) => {
  q.receive(opened(1), true);
  q.receive(opened(2));
  q.receive(opened(3));
  q.rank(3, 1, "urgent", "human");
  eq(q.rank(3, 4, "small", "agent"), false);
  const j = q.claim()!;
  eq(j.issue, 3);
  eq(q.claim(), null);
  q.release(j, "saved", { stage: "blocked", reason: "pending" });
  eq(q.claim()?.issue, 2);
});
check("QA 待ち中の別件と再修正", (q) => {
  submit(q);
  q.receive(opened(2));
  const b = q.claim()!;
  eq(b.issue, 2);
  eq(q.result(1, { ...sample, qa: "failed" }), "queued");
  eq(q.claim(), null);
  q.release(b, "branch/2", { stage: "blocked", reason: "waiting" });
  const a = q.claim()!;
  eq(a.issue, 1);
  eq(a.checkpoint, "branch/1");
  eq(a.attempt, 2);
});
check("再開の重複と古い実行からの解放を拒否", (q) => {
  q.receive(opened(1));
  const first = q.claim()!;
  const blocked = { stage: "blocked", reason: "waiting" } as const;
  q.release(first, "1", blocked);
  eq(q.resume(1, "comment-1", "回答"), true);
  const second = q.claim()!;
  let failed = false;
  try {
    q.release(first, "1", blocked);
  } catch {
    failed = true;
  }
  eq(failed, true);
  q.release(second, "2", blocked);
  eq(q.resume(1, "comment-1", "回答"), false);
  eq(q.get(1)?.stage, "blocked");
});
check("trial・shadow・証跡不足・部分検証で合格しない", (q) => {
  submit(q);
  for (
    const patch of [
      { mode: "trial" },
      { mode: "shadow" },
      { ci: "pending" },
      { qa: "partial" },
      { evidenceVerified: false },
      { regressionVerified: false },
      { reviewClear: false },
    ] as const
  ) eq(q.result(1, { ...sample, ...patch }), "qa");
  eq(q.result(1, { ...sample, mode: "shadow", ci: "failed" }), "queued");
});
check("最新 SHA でのみ合格。追コミットで失効", (q) => {
  submit(q);
  eq(q.result(1, sample), "review");
  const sha = "c".repeat(40);
  eq(q.changeHead(1, sample.sha, sha), true);
  eq(q.result(1, sample), "ignored");
  eq(q.get(1)?.stage, "qa");
  q.expect(1, sha, "2");
  eq(q.result(1, { ...sample, sha, run: "2" }), "review");
});
Deno.test("SQLite 再接続・別接続間での排他と復元", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/queue.sqlite";
  const a = new Queue(path), b = new Queue(path);
  try {
    a.receive(opened(1));
    b.receive(opened(2));
    const job = a.claim()!;
    eq(b.claim(), null);
    a.release(job, "ref", { stage: "qa", sha: sample.sha });
  } finally {
    a.close();
    b.close();
  }
  const c = new Queue(path);
  try {
    eq(c.get(1)?.checkpoint, "ref");
    eq(c.claim()?.issue, 2);
    eq(c.history().length, 5);
  } finally {
    c.close();
    Deno.removeSync(dir, { recursive: true });
  }
});
check("同一 SHA の再実行でも古い attempt では合格しない", (q) => {
  submit(q);
  eq(q.expect(1, sample.sha, "mock/2"), true);
  eq(q.expect(1, sample.sha, sample.run), false);
  eq(q.result(1, sample), "ignored");
  eq(q.result(1, { ...sample, run: "mock/2" }), "review");
});
check("中断時は管理側で後片付けを確認するまで作業枠を維持", (q) => {
  q.receive(opened(1));
  q.receive(opened(2));
  q.claim();
  const active = q.list().find((j) => j.stage === "working")!;
  eq(q.claim(), null);
  q.release(active, "recovery", { stage: "blocked", reason: "interrupted" });
  eq(q.claim()?.issue, 2);
});
