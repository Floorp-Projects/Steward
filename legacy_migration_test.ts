import { DatabaseSync } from "node:sqlite";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { previewMigration } from "./legacy_migration.ts";
import { MockServices } from "./outbox.ts";
import { Queue } from "./queue.ts";

const { legacy, candidate } = fixture;
const [first, second] = legacy.threads;

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

function hold(a: unknown, b: unknown, reason: string) {
  const result = previewMigration(a, b);
  if (result.ok) throw Error("unexpected match");
  eq(result.reason, reason);
  eq(JSON.stringify(result).includes("free-text"), false);
}

Deno.test("移行照合は Issue 順に依存せず、繰り返しても入力を変えない", () => {
  const before = JSON.stringify(fixture);
  for (let i = 0; i < 2; i++) {
    const result = previewMigration(legacy, candidate);
    if (!result.ok) throw Error(result.reason);
    eq(result.threads, 2);
    eq(result.replies, 2);
    eq(result.pending, 1);
  }
  eq(JSON.stringify(fixture), before);
});

Deno.test("どちらかの対象範囲・配信・投稿担当が未確定なら保留", () => {
  for (
    const patch of [
      { scope: "unknown" },
      { delivery: "in-flight" },
      { delivery: "unknown" },
      { threads: [first, { ...second, owner: "steward" }] },
    ]
  ) {
    const input = { ...legacy, ...patch };
    hold(input, candidate, "unsettled");
    hold(legacy, input, "unsettled");
  }
});

Deno.test("空の台帳、範囲外の値・自由記述・余分な項目を両側一致でも拒否", () => {
  for (
    const input of [
      null,
      [],
      { ...legacy, threads: [] },
      { ...legacy, version: 2 },
      { ...legacy, repository: "other" },
      { ...legacy, notes: "free-text" },
      { ...legacy, threads: [null] },
      ...[
        { issue: 0 },
        { issue: 2.5 },
        { issue: 2 ** 53 },
        { issue: "900001" },
        { thread: "thread-01" },
        { channel: " " },
        { request: "" },
        { report: ["report-1", "report-2"] },
        { report: "free-text" },
        { state: "unknown" },
        { replies: ["free-text"] },
        { replies: null },
        { body: "free-text" },
      ].map((patch) => ({ ...legacy, threads: [{ ...first, ...patch }] })),
    ]
  ) hold(input, input, "invalid");
});

Deno.test("両側に同じ重複があっても Issue と参照は一意", () => {
  for (
    const patch of [
      first,
      { issue: first.issue },
      { thread: first.thread },
      { request: first.request },
      { report: first.report },
      { replies: ["reply-2"] },
      { replies: ["reply-3", "reply-3"] },
    ]
  ) {
    const input = { ...legacy, threads: [first, { ...second, ...patch }] };
    hold(input, input, "duplicate");
  }
});

Deno.test("件数、Issue 集合、アカウント、各参照と返信の順序を照合", () => {
  const short = { ...legacy, threads: [first] };
  hold(legacy, short, "coverage");
  hold(short, candidate, "coverage");
  hold(legacy, { ...candidate, account: "bot-2" }, "account");
  hold(
    legacy,
    { ...legacy, threads: [first, { ...second, issue: 900003 }] },
    "coverage",
  );
  for (
    const patch of [
      { channel: "channel-2" },
      { thread: "thread-3" },
      { report: "report-3" },
      { request: "request-3" },
      { state: "done" },
      { replies: ["reply-2", "reply-1"] },
      { replies: ["reply-1"] },
    ]
  ) {
    hold(
      legacy,
      { ...legacy, threads: [{ ...first, ...patch }, second] },
      "mismatch",
    );
  }
  hold(legacy, {
    ...legacy,
    threads: [
      { ...first, report: second.report },
      { ...second, report: first.report },
    ],
  }, "mismatch");
});

Deno.test("既存スレッドの応答消失、再起動、切り戻し後も同じ受領を再利用", () => {
  eq(previewMigration(legacy, candidate).ok, true);
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const local = dir + "/queue.sqlite", remote = dir + "/mock.sqlite";
  const a = "discord/thread/" + first.thread;
  const b = "discord/thread/" + second.thread;
  try {
    const queue = new Queue(local), mock = new MockServices(remote);
    try {
      for (const { issue, thread, report, request } of candidate.threads) {
        eq(mock.importThread(issue, thread, report, request), true);
      }
      eq(mock.switchOwner(first.issue, "legacy"), true);
      queue.outbox.reserve(first.issue, "progress", ["discord"], "{}");
      mock.loseReply = "discord";
      queue.outbox.drain(mock);
      eq(mock.receipts().length, 1);
      eq(mock.receipts()[0].ref, a);
      eq(queue.outbox.pending()[0].tries, 1);
    } finally {
      queue.close();
      mock.close();
    }

    const db = new DatabaseSync(remote);
    try {
      for (const t of legacy.threads) {
        const row = db.prepare("SELECT * FROM legacy WHERE issue=?").get(
          t.issue,
        )!;
        eq(row.thread, t.thread);
        eq(row.report, t.report);
        eq(row.request, t.request);
        eq(row.owner, t === first ? "steward" : "legacy");
      }
    } finally {
      db.close();
    }

    const q = new Queue(local), m = new MockServices(remote);
    try {
      const lost = q.outbox.pending()[0];
      eq(m.switchOwner(first.issue, "steward"), true);
      eq(m.switchOwner(first.issue, "steward"), false);
      eq(m.switchOwner(second.issue, "legacy"), true);
      q.outbox.reserve(first.issue, "follow-up", ["discord"], "{}");
      q.outbox.reserve(second.issue, "progress", ["discord"], "{}");
      q.outbox.drain(m);
      q.outbox.drain(m);
      const blocked = q.outbox.pending();
      eq(blocked.length, 2);
      eq(blocked[0].id, lost.id);
      eq(blocked[0].tries, 3);
      eq(blocked[1].tries, 0);
      eq(m.receipts().length, 2);
      eq(m.receipts().filter((r) => r.ref === b).length, 1);

      // Reconcile the original receipt before releasing the blocked stream.
      const key = "Floorp/discord/" + first.issue + "/" + lost.id;
      eq(m.receipts().find((r) => r.key === key)?.ref, a);
      eq(m.switchOwner(first.issue, "legacy"), true);
      eq(q.outbox.retry(lost.id), 1);
      q.outbox.drain(m);
      q.outbox.drain(m);
      eq(q.outbox.pending().length, 0);
      eq(m.objects().length, 2);
      eq(m.receipts().length, 3);
      eq(m.receipts().filter((r) => r.key === key).length, 1);
      eq(
        m.receipts().filter((r) => r.ref === a && r.event === "follow-up")
          .length,
        1,
      );
    } finally {
      q.close();
      m.close();
    }
  } finally {
    Deno.removeSync(local);
    Deno.removeSync(remote);
    Deno.removeSync(dir);
  }
});
