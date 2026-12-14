import { opened, sample } from "./demo.ts";
import { metrics } from "./metrics.ts";
import { Queue } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const now = new Date("2026-01-01T09:02:00+09:00");
const utc = (offset: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString().slice(0, 19)
    .replace("T", " ");

Deno.test("分類前の受信時刻を保持し、新規と既存の滞留を UTC で集計する", () => {
  const q = new Queue();
  try {
    q.intake(900001, "delivery-1", false);
    const received = q.awaitingClassification()[0].received;
    q.classify(900001, "normal");
    q.receive(opened(900002), true);
    q.receive(opened(900003));
    q.receive(opened(900004), false, "private", "security");
    q.intake(900005, "unclassified", false);
    q.rank(900001, 1, "free-text", "human");
    q.note(900002, "tabs", "approved", "page", "actor", "summary");
    const history = q.history();
    eq(JSON.parse(String(history[0].detail)).received, received);
    q.history = () =>
      history.map((h, i) => ({
        ...h,
        ts: utc(30 + i * 10),
        detail: i === 0 ? JSON.stringify({ received: utc(5) }) : h.detail,
      }));
    const result = metrics(q, now);
    eq(result.newIssues.open, 2);
    eq(result.newIssues.oldestSeconds, 115);
    eq(result.backlog.open, 1);
    eq(result.backlog.oldestSeconds, 80);
    eq(result.firstReview.count, 0);
    eq(result.firstReview.meanSeconds, null);
    for (
      const value of ["90000", "free-text", "actor", "summary", "security"]
    ) {
      eq(JSON.stringify(result).includes(value), false);
    }
  } finally {
    q.close();
  }
});

Deno.test("QA 失敗後の再着手と初回レビューまでの占有・待機を区分し、再審査は二重集計しない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "a", { stage: "qa", sha: sample.sha });
    q.expect(1, sample.sha, sample.run);
    eq(q.result(1, { ...sample, qa: "failed" }), "queued");
    q.release(q.claim()!, "b", { stage: "qa", sha: sample.sha });
    q.expect(1, sample.sha, "retry");
    eq(q.result(1, { ...sample, run: "retry" }), "review");
    const sha = "b".repeat(40);
    q.changeHead(1, sample.sha, sha);
    q.expect(1, sha, "new");
    eq(q.result(1, { ...sample, sha, run: "new" }), "review");
    q.finish(1, sha);
    const history = q.history.bind(q);
    q.history = () => history().map((h, i) => ({ ...h, ts: utc(i * 5) }));
    const before = metrics(q, now);
    eq(before.newIssues.open, 0);
    eq(before.newIssues.oldestSeconds, null);
    eq(before.firstReview.count, 1);
    eq(before.firstReview.meanSeconds, 45);
    eq(before.firstReview.meanWorkingSeconds, 10);
    eq(before.firstReview.meanWaitingSeconds, 35);
    eq(before.postQaClaims, 1);
    q.reopen(1, "return", "reason");
    q.release(q.claim()!, "c", { stage: "reporter", reason: "version" });
    q.answer(1, "answer");
    q.release(q.claim()!, "d", {
      stage: "blocked",
      hold: "spec",
      reason: "spec",
    });
    q.resume(1, "decision", "resolved");
    const after = metrics(q, now);
    eq(after.newIssues.oldestSeconds, 120);
    eq(after.firstReview.count, 1);
    eq(after.firstReview.meanSeconds, 45);
    eq(after.postQaClaims, 3);
    eq(after.resumed, 2);
    eq(after.reopened, 1);
  } finally {
    q.close();
  }
});

Deno.test("時刻の欠落・不正・未来を 0 秒と混同せず、機密案件の履歴を除外する", () => {
  const q = new Queue();
  try {
    for (const issue of [1, 2, 3, 4, 5]) {
      q.receive(
        opened(issue),
        false,
        undefined,
        issue === 5 ? "security" : null,
      );
    }
    const history = q.history();
    q.history = () => [
      { ...history[0], ts: utc(120) },
      { ...history[1], ts: utc(121) },
      { ...history[2], ts: "2026-02-31 00:00:00" },
      { ...history[4], ts: utc(0) },
      { ...history[4], ts: utc(1), event: "resumed" },
    ];
    const result = metrics(q, now);
    eq(result.newIssues.open, 4);
    eq(result.newIssues.oldestSeconds, 0);
    eq(result.newIssues.unknownAge, 3);
    eq(result.backlog.oldestSeconds, null);
    eq(result.resumed, 0);
  } finally {
    q.close();
  }
});

Deno.test("人間の Close は終了確認で占有を区切り、再開を数え、初回レビューを案件単位で平均する", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2), true);
    const [a, b] = q.history();
    const review = JSON.stringify({ stage: "review" });
    q.history = () => [
      { ...a, ts: utc(0) },
      { ...a, ts: utc(10), event: "claimed" },
      { ...a, ts: utc(15), event: "priority" },
      { ...a, ts: utc(30), event: "human-closed" },
      { ...a, ts: utc(40), event: "human-reopened" },
      { ...a, ts: utc(50), event: "claimed" },
      { ...a, ts: utc(60), event: "qa" },
      { ...a, ts: utc(70), event: "result", detail: review },
      { ...b, ts: utc(70) },
      { ...b, ts: utc(80), event: "claimed" },
      { ...b, ts: utc(90), event: "qa" },
      { ...b, ts: utc(110), event: "result", detail: review },
    ];
    const result = metrics(q, now);
    eq(result.reopened, 1);
    eq(result.resumed, 0);
    eq(result.firstReview.count, 2);
    eq(result.firstReview.meanSeconds, 55);
    eq(result.firstReview.meanWorkingSeconds, 20);
    eq(result.firstReview.meanWaitingSeconds, 35);
  } finally {
    q.close();
  }
});
Deno.test("重複した受付で滞留を短縮せず、集計済みレビューの後に見つかった矛盾も除外", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const [a, b] = q.history();
    const steps = (e: typeof a) => [
      { ...e, ts: utc(10), event: "claimed" },
      { ...e, ts: utc(20), event: "qa" },
      {
        ...e,
        ts: utc(30),
        event: "result",
        detail: JSON.stringify({ stage: "review" }),
      },
    ];
    q.history = () => [
      { ...a, ts: utc(0) },
      { ...a, ts: utc(5) },
      ...steps(a),
      { ...b, ts: utc(1) },
      ...steps(b),
      { ...b, ts: utc(35), event: "backlog" },
    ];
    const m = metrics(q, now);
    eq(m.newIssues.unknownAge, 2);
    eq(m.newIssues.oldestSeconds, null);
    eq(m.firstReview.count, 0);
  } finally {
    q.close();
  }
});
Deno.test("担当着手の記録がない報告者待ちはレビューまでの占有時間を確定しない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const [a] = q.history();
    q.history = () => [
      { ...a, ts: utc(0) },
      { ...a, ts: utc(1), event: "reporter" },
      { ...a, ts: utc(5), event: "resumed" },
      { ...a, ts: utc(10), event: "claimed" },
      { ...a, ts: utc(20), event: "qa" },
      {
        ...a,
        ts: utc(30),
        event: "result",
        detail: JSON.stringify({ stage: "review" }),
      },
    ];
    eq(metrics(q, now).firstReview.count, 0);
  } finally {
    q.close();
  }
});
Deno.test("後続のQAで初回レビュー時点に不足した証拠を補わない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const [a] = q.history();
    q.history = () => [
      { ...a, ts: utc(0) },
      {
        ...a,
        ts: utc(10),
        event: "result",
        detail: JSON.stringify({ stage: "review" }),
      },
      { ...a, ts: utc(20), event: "claimed" },
      { ...a, ts: utc(30), event: "qa" },
    ];
    eq(metrics(q, now).firstReview.count, 0);
  } finally {
    q.close();
  }
});
