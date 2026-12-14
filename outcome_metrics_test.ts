import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import type { OutcomeDecision } from "./outcome_metrics.ts";
import type { Operation } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { mergeRepair } from "./testing/outcome.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const operator = { id: "synthetic-operator", grants: ["decision"] as const };
const date = (offset: number) => new Date(Date.UTC(2026, 0, 3, 0, 0, offset));
const utc = (offset: number) =>
  date(offset).toISOString().replace(".000Z", "Z");
const sqlite = (offset: number) => utc(offset).slice(0, 19).replace("T", " ");

function setup() {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const db = new DatabaseSync(path);
  function open(issue: number, queued = 0, received = queued, backlog = false) {
    eq(q.receive(opened(issue), backlog), true);
    db.prepare("UPDATE history SET ts=?,detail=? WHERE issue=?").run(
      sqlite(queued),
      JSON.stringify({ received: sqlite(received) }),
      issue,
    );
  }
  function add(issue: number, at: number, event: string, detail: object = {}) {
    return Number(
      db.prepare("INSERT INTO history(issue,ts,event,detail) VALUES(?,?,?,?)")
        .run(issue, sqlite(at), event, JSON.stringify(detail)).lastInsertRowid,
    );
  }
  const merge = (issue: number, at: number) => mergeRepair(q, issue, utc(at));
  function reserve(issue: number, event = "reporter") {
    q.outbox.reserve(
      issue,
      event,
      ["github"],
      JSON.stringify({ job: { issue, attempt: 1, stage: event } }),
    );
  }
  function classify(
    issue: number,
    eventId: number,
    decisionId: number,
    outcome: OutcomeDecision["outcome"],
    at = 80,
    previous?: number,
    recordedAt = at,
    actor = operator.id,
  ) {
    const now = Date.now;
    Date.now = () => date(recordedAt).getTime();
    try {
      return q.outcomes.classify({ ...operator, id: actor }, {
        issue,
        eventId,
        decisionId,
        observedAt: utc(at),
        outcome,
        previous,
      });
    } finally {
      Date.now = now;
    }
  }
  return {
    db,
    get q() {
      return q;
    },
    open,
    add,
    merge,
    reserve,
    classify,
    restart() {
      q.close();
      q = new Queue(path);
    },
    measure: (from = 0, to = 100) => q.outcomes.measure(date(from), date(to)),
    close() {
      db.close();
      q.close();
      Deno.removeSync(path);
    },
  };
}
function sent(op: Operation, at: number, changes: object = {}) {
  return JSON.stringify({
    ...op.event === "reporter" ? { kind: "question", attempt: 1 } : {
      kind: op.event,
      repo: REPO,
      id: op.id,
      event: 42,
      updatedAt: utc(at + 15),
    },
    botId: 3,
    issue: op.issue,
    comment: 50000 + op.id,
    created: utc(at),
    ...changes,
  });
}

Deno.test("分類前の受付から GitHub の最初の実コメントまでを測り、送信予約・別サービス・PRを除外", async () => {
  const f = setup();
  try {
    f.open(100001, 10, 5);
    f.add(100001, 15, "claimed");
    f.add(100001, 25, "reporter");
    f.reserve(100001);
    f.reserve(100001);
    f.open(100002, 10, 10, true);
    f.reserve(100002, "qa");
    f.open(100003, 100);
    f.open(100004, -1);
    const before = f.measure().firstResponse;
    eq(before.eligible, 2);
    eq(before.noReceipt, 2);
    eq(before.count, 0);
    eq(before.meanSeconds, null);
    let order = 0;
    await f.q.outbox.drainAsync({
      lookup: () => ({ kind: "unknown" }),
      apply: (_, op) =>
        op.target === "github" && op.event === "reporter"
          ? sent(op, order++ === 0 ? 55 : 70)
          : sent({ ...op, event: "reporter" }, 15),
    });
    const result = f.q.readView(() => f.measure().firstResponse);
    eq(result.eligible, 2);
    eq(result.count, 1);
    eq(result.meanSeconds, 50);
    eq(result.meanWorkingSeconds, 10);
    eq(result.meanWaitingSeconds, 40);
    eq(result.breakdownCount, 1);
    eq(result.noReceipt, 1);
    eq(f.measure(0, 55).firstResponse.noReceipt, 2);
    eq(f.measure(6, 100).firstResponse.count, 0);
    eq(f.measure(0, 56).firstResponse.count, 1);
    eq(JSON.stringify(f.measure()).includes("100001"), false);
    f.restart();
    eq(JSON.stringify(f.measure().firstResponse), JSON.stringify(result));
  } finally {
    f.close();
  }
});

Deno.test("応答消失は未受領とし、再起動後に照合したコメントの元時刻を一度だけ採用", async () => {
  const f = setup();
  try {
    f.open(7);
    f.reserve(7);
    let writes = 0;
    await f.q.outbox.drainRoutes((op) =>
      op.target === "github"
        ? {
          apply: () => {
            writes++;
            throw Error("response lost");
          },
          lookup: () => ({ kind: "unknown" }),
        }
        : undefined
    );
    eq(f.measure().firstResponse.noReceipt, 1);
    f.restart();
    for (let i = 0; i < 2; i++) {
      await f.q.outbox.drainRoutes((op) =>
        op.target === "github"
          ? {
            apply: () => {
              writes++;
              return "unexpected";
            },
            lookup: (_, op) => ({ kind: "confirmed", receipt: sent(op, 40) }),
          }
          : undefined
      );
    }
    eq(writes, 1);
    eq(f.measure().firstResponse.meanSeconds, 40);
    eq(f.measure().firstResponse.count, 1);
  } finally {
    f.close();
  }
});

Deno.test("完了・再開はコメント作成時刻だけを採用し、旧受領・不整合・時刻欠測・真の0秒を区別", async () => {
  const f = setup();
  try {
    for (let id = 1; id <= 10; id++) {
      f.open(id, 10, id === 9 ? 11 : 10);
      f.reserve(
        id,
        id === 1 || id === 2 ? "closed" : id === 3 ? "reopened" : "reporter",
      );
    }
    f.reserve(2);
    f.add(10, 20, "claimed");
    f.add(10, 15, "reporter");
    await f.q.outbox.drainRoutes((op) =>
      op.target === "github"
        ? {
          lookup: () => ({ kind: "unknown" }),
          apply: (_, op) => {
            switch (op.issue) {
              case 1:
                return sent(op, 30);
              case 2:
                return sent(
                  op,
                  50,
                  op.event === "closed" ? { created: undefined } : {},
                );
              case 3:
                return sent(op, 10);
              case 4:
                return sent(op, 9);
              case 5:
                return sent(op, 44, { issue: 1 });
              case 6:
                return sent(op, 46, { attempt: 2 });
              case 7:
                return sent(op, 49, { created: "2026-02-31T00:00:09Z" });
              case 8:
                return "synthetic legacy receipt";
              default:
                return sent(op, 50);
            }
          },
        }
        : undefined
    );
    const s = f.measure().firstResponse;
    eq(s.eligible, 9);
    eq(s.unknownIntake, 1);
    eq(s.count, 3);
    eq(s.meanSeconds, 20);
    eq(s.breakdownCount, 2);
    eq(s.meanWorkingSeconds, 0);
    eq(s.meanWaitingSeconds, 10);
    eq(s.unknownTime, 6);
    eq(s.noReceipt, 0);
    eq(f.measure(10, 11).firstResponse.meanSeconds, 0);
  } finally {
    f.close();
  }
});

Deno.test("同期間の正式修正を案件別に集計。単純Close・旧修正・未分類を回帰なしと推測しない", async () => {
  const f = setup();
  try {
    f.open(1, -60);
    const a = await f.merge(1, 0), b = await f.merge(1, 50);
    f.open(2, -60);
    const c = await f.merge(2, 98);
    f.open(3, -60);
    const d = await f.merge(3, -1);
    f.open(4, -60);
    await f.merge(4, 100);
    f.open(5, -60);
    f.open(6, -60);
    f.add(5, 1, "human-closed");
    const synthetic = f.add(6, 2, "closed", {
      kind: "merged",
      sha: "a".repeat(40),
    });
    const r = () => f.measure().regression;
    eq(r().fixed, 2);
    eq(r().unclassified, 2);
    eq(r().rate, null);
    eq(f.classify(1, a, 1, "clear", 15), true);
    eq(f.classify(1, b, 2, "regression", 70), true);
    eq(f.classify(1, b, 2, "regression", 70), false);
    eq(f.classify(2, c, 3, "clear", 97), false);
    eq(f.classify(3, d, 4, "regression", 75), true);
    eq(f.classify(6, synthetic, 5, "regression"), false);
    eq(r().fixed, 2);
    eq(r().confirmed, 1);
    eq(r().unclassified, 1);
    eq(r().rate, null);
    eq(f.classify(2, c, 3, "clear", 99), true);
    eq(r().rate, 0.5);
    eq(r().clear, 1);
    eq(f.measure(0, 99).regression.rate, null);
    eq(f.measure(1, 98).regression.rate, 1);
    eq(f.measure(51, 98).regression.rate, null);
    eq(f.measure(51, 98).regression.fixed, 0);
    f.restart();
    eq(r().rate, 0.5);
    eq(f.classify(1, b, 6, "clear", 101, 2), true);
    eq(r().rate, 0.5);
    eq(f.measure(0, 110).regression.unclassified, 1);
    eq(f.measure(0, 110).regression.confirmed, 0);
  } finally {
    f.close();
  }
});

Deno.test("再開を再発と即断せず、権限・案件・履歴・前判断を照合して人間の訂正を履歴化", () => {
  const f = setup();
  try {
    f.open(1);
    f.open(2);
    const a = f.add(1, 1, "reopened"), b = f.add(2, 2, "human-reopened");
    f.add(1, 100, "human-reopened");
    const resume = f.add(1, 15, "resumed");
    const get = () => f.measure().reopenReasons;
    eq(get().total, 2);
    eq(get().unclassified, 2);
    eq(get().recurrence, 0);
    eq(
      f.q.outcomes.classify({ id: "denied", grants: [] }, {
        issue: 1,
        eventId: a,
        decisionId: 1,
        outcome: "recurrence",
        observedAt: utc(5),
      }),
      false,
    );
    eq(f.classify(2, a, 1, "recurrence"), false);
    eq(f.classify(1, resume, 1, "recurrence"), false);
    eq(f.classify(1, a, 1, "regression"), false);
    eq(f.classify(1, a, 1, "recurrence", 50), true);
    eq(f.classify(2, b, 1, "misclassification", 60), false);
    eq(f.classify(2, b, 2, "misclassification", 60), true);
    eq(get().recurrence, 1);
    eq(get().misclassification, 1);
    eq(get().unclassified, 0);
    eq(f.classify(2, b, 3, "other", 64), false);
    eq(f.classify(2, b, 3, "other", 64, 1), false);
    eq(f.classify(2, b, 3, "other", 59, 2), false);
    eq(f.classify(2, b, 3, "other", 64, 2), true);
    f.restart();
    eq(get().other, 1);
    eq(get().misclassification, 0);
    eq(f.measure(0, 64).reopenReasons.misclassification, 1);
    eq(f.measure(0, 50).reopenReasons.unclassified, 2);
    eq(JSON.stringify(f.measure()).includes(operator.id), false);
  } finally {
    f.close();
  }
});

Deno.test("後から機密に再分類した案件は、確認中から初回返信・修正・人間判定の全てを集計外にする", async () => {
  const f = setup();
  try {
    f.open(7);
    f.reserve(7);
    await f.q.outbox.drainRoutes((op) =>
      op.target === "github"
        ? {
          lookup: () => ({ kind: "unknown" }),
          apply: (_, op) => sent(op, 8),
        }
        : undefined
    );
    const fix = await f.merge(7, 20), reopen = f.add(7, 40, "reopened");
    eq(f.classify(7, fix, 1, "regression"), true);
    eq(f.classify(7, reopen, 2, "recurrence"), true);
    eq(f.measure().regression.rate, 1);
    eq(f.measure().firstResponse.count, 1);
    eq(
      f.q.github.observe({
        issue: 7,
        delivery: "notice",
        action: "edited",
        state: "open",
        assigned: false,
        updatedAt: utc(90),
      }),
      true,
    );
    const excluded = () => {
      const m = f.measure();
      eq(m.firstResponse.eligible, 0);
      eq(m.firstResponse.unknownIntake, 0);
      eq(m.regression.fixed, 0);
      eq(m.regression.rate, null);
      eq(m.reopenReasons.total, 0);
      eq(f.classify(7, fix, 3, "clear", 91, 1), false);
    };
    excluded();
    eq(
      f.q.github.confirm(7, f.q.github.get(7)!.revision, "security"),
      "security",
    );
    f.restart();
    excluded();
  } finally {
    f.close();
  }
});

Deno.test("締め後に判定した再開は月末の未分類を維持し、訂正履歴と最新判断を別に照合", () => {
  const f = setup();
  try {
    f.open(1);
    const event = f.add(1, 10, "reopened");
    eq(f.classify(1, event, 1, "other", 90, undefined, 80), false);
    eq(f.classify(1, event, 1, "other", 75, undefined, 110, "first"), true);
    eq(f.classify(1, event, 2, "recurrence", 120, 1, 130, "second"), true);
    f.restart();
    const month = f.measure();
    eq(month.reopenReasons.unclassified, 1);
    eq(month.followUp.reopenReasons.recurrence, 1);
    eq(month.followUp.reopenReasons.other, 0);
    const history = f.q.outcomes.history(operator, 1, event);
    eq(history.length, 2);
    eq(history[0].actor, "first");
    eq(history[0].recordedAt, date(110).toISOString());
    eq(history[1].actor, "second");
    eq(history[1].previous, 1);
    eq(
      f.q.outcomes.history({ ...operator, grants: ["view"] }, 1, event).length,
      0,
    );
  } finally {
    f.close();
  }
});
