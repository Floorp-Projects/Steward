import { DatabaseSync } from "node:sqlite";
import { LegacyStore } from "./legacy_store.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { matchMigration, previewMigration } from "./legacy_migration.ts";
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
  eq("threads" in result, false);
  eq(JSON.stringify(result).includes("free-text"), false);
}

Deno.test("移行照合は添付・依頼の複数件と 0 件に対応し、Issue・添付・依頼の並び替えを許容", () => {
  const before = JSON.stringify(fixture);
  for (const [a, b] of [[legacy, candidate], [candidate, legacy]]) {
    const result = previewMigration(a, b);
    if (!result.ok) throw Error(result.reason);
    eq(result.threads, 2);
    eq(result.reports, 2);
    eq(result.requests, 2);
    eq(result.pending, 1);
    eq(result.replies, 3);
    eq(result.pendingReplies, 2);
    eq("account" in result, false);
    const match = matchMigration(a, b);
    if (!match.ok) throw Error(match.reason);
    eq(match.account, legacy.account);
    const row = match.threads.get(first.issue)!;
    eq(row.reports.join(","), "report-1,report-2");
    eq(row.requests[0].id, "request-1");
    eq(row.requests[0].state, "pending");
    eq(row.replies[0].state, "handled");
    eq(match.threads.get(second.issue)!.replies.length, 0);
    // Persistable records must not share references with either input.
    row.reports.pop();
    row.requests[0].state = "done";
    row.replies[0].state = "pending";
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
      { ...legacy, version: 1 },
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
        { reports: "report-1" },
        { reports: ["free-text"] },
        { reports: ["request-1"] },
        { requests: null },
        { requests: [null] },
        { requests: [{ id: "request-1", state: "handled" }] },
        { requests: [{ id: "request-1", state: "done", body: "free-text" }] },
        { requests: [{ id: "reply-1", state: "pending" }] },
        { replies: ["free-text"] },
        { replies: [{ id: "reply-1", state: "done" }] },
        { replies: [{ id: "reply-1" }] },
        { replies: [{ id: "reply-0", state: "pending" }] },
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
      { requests: [{ id: "request-1", state: "done" }] },
      { reports: ["report-1"] },
      { replies: [{ id: "reply-2", state: "handled" }] },
      { reports: ["report-3", "report-3"] },
      {
        requests: [{ id: "request-3", state: "pending" }, {
          id: "request-3",
          state: "done",
        }],
      },
      {
        replies: [{ id: "reply-4", state: "pending" }, {
          id: "reply-4",
          state: "handled",
        }],
      },
    ]
  ) {
    const input = { ...legacy, threads: [first, { ...second, ...patch }] };
    hold(input, input, "duplicate");
    hold(legacy, input, "duplicate");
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
      { reports: ["report-1", "report-3"] },
      { reports: [] },
      { requests: [first.requests[0]] },
      { requests: [{ id: "request-3", state: "pending" }, first.requests[1]] },
      {
        requests: [{ ...first.requests[0], state: "done" }, {
          ...first.requests[1],
          state: "pending",
        }],
      },
      { replies: [first.replies[0], first.replies[2], first.replies[1]] },
      { replies: first.replies.slice(1) },
      {
        replies: [
          { ...first.replies[0], state: "pending" },
          ...first.replies.slice(1),
        ],
      },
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
      { ...first, reports: second.reports },
      { ...second, reports: first.reports },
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
      eq(mock.threads.import(legacy, candidate).ok, true);
      eq(mock.switchOwner(first.issue, "legacy", 0), true);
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

    const q = new Queue(local), m = new MockServices(remote);
    try {
      const lost = q.outbox.pending()[0];
      eq(m.switchOwner(first.issue, "steward", 1), true);
      eq(m.switchOwner(first.issue, "steward", 1), false);
      eq(m.switchOwner(second.issue, "legacy", 0), true);
      q.outbox.reserve(first.issue, "follow-up", ["discord"], "{}");
      q.outbox.reserve(second.issue, "progress", ["discord"], "{}");
      q.outbox.drain(m);
      q.outbox.drain(m);
      const blocked = q.outbox.pending();
      eq(blocked.length, 1);
      eq(blocked[0].event, "follow-up");
      eq(blocked[0].tries, 2);
      eq(m.receipts().length, 2);
      eq(m.receipts().filter((r) => r.ref === b).length, 1);

      // Receipt lookup is safe even while the legacy owner holds the stream.
      const key = "Floorp/discord/" + first.issue + "/" + lost.id;
      eq(m.receipts().find((r) => r.key === key)?.ref, a);
      eq(m.switchOwner(first.issue, "legacy", 2), true);
      eq(q.outbox.retry(lost.id), 0);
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

Deno.test("旧スレッドの添付・依頼・未処理返信を再起動後も順番に引き継ぐ", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const issue = first.issue;
  let m = new MockServices(path);
  try {
    eq(m.threads.import(legacy, candidate).ok, true);
    const a = m.threads.get(issue)!;
    eq(a.account, legacy.account);
    eq(a.thread, first.thread);
    eq(a.channel, first.channel);
    eq(a.owner, "legacy");
    eq(a.reports.join(), first.reports.join());
    eq(a.requests.length, 2);
    eq(m.threads.get(second.issue)?.requests.length, 0);
    eq(m.threads.get(second.issue)?.reports.length, 0);
    eq(m.threads.get(second.issue)?.replies.length, 0);
    eq(m.threads.complete(issue, "steward", 0, "reply-2"), false);
    eq(m.switchOwner(issue, "legacy"), false);
    eq(m.switchOwner(issue, "legacy", 0), true);
    eq(m.threads.complete(issue, "steward", 1, "reply-1"), false);
    eq(m.threads.complete(issue, "steward", 1, "reply-3"), false);
    eq(m.threads.complete(issue, "steward", 1, "reply-2"), true);
    eq(m.threads.complete(issue, "steward", 1, "request-2"), false);
    eq(m.threads.complete(issue, "steward", 1, "request-1"), true);
    m.close();
    m = new MockServices(path);
    const replay = m.threads.import(candidate, legacy);
    if (!replay.ok) throw Error(replay.reason);
    eq(replay.inserted, 0);
    const resumed = m.threads.get(issue)!;
    eq(resumed.generation, 1);
    eq(resumed.owner, "steward");
    eq(resumed.reports.join(), first.reports.join());
    eq(resumed.requests.map((x) => x.state).join(), "done,done");
    eq(resumed.replies.map((x) => x.state).join(), "handled,handled,pending");
    eq(m.threads.complete(issue, "steward", 1, "reply-2"), false);
    eq(m.switchOwner(issue, "steward", 1), true);
    eq(m.threads.complete(issue, "steward", 1, "reply-3"), false);
    eq(m.threads.complete(issue, "legacy", 2, "reply-3"), true);
    eq(m.switchOwner(issue, "legacy", 0), false);
    eq(m.switchOwner(issue, "legacy", 2), true);
    eq(m.switchOwner(issue, "steward", 1), false);
    eq(m.threads.complete(issue, "steward", 3, "reply-3"), false);
    eq(m.threads.get(issue)?.replies.every((r) => r.state === "handled"), true);
    eq(m.effects().length, 0);
    eq(m.receipts().length, 0);
  } finally {
    m.close();
    Deno.removeSync(path);
  }
});

Deno.test("移行後は両側の一覧で同じ案件が抜けても再登録せず、全件を含む追加だけを許可", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let db = new DatabaseSync(path);
  try {
    const initial = new LegacyStore(db);
    eq(initial.import(legacy, candidate).ok, true);
    eq(initial.switchOwner(first.issue, "legacy", 0), true);
    db.close();
    db = new DatabaseSync(path);
    const store = new LegacyStore(db);
    const third = { ...second, issue: 900003, thread: "thread-3" };
    for (const threads of [[second], [third, second], [first, third]]) {
      const batch = { ...legacy, threads };
      eq(store.importInventory(batch, structuredClone(batch)).ok, false);
      eq(store.get(third.issue), null);
      eq(store.get(first.issue)?.owner, "steward");
    }
    const complete = { ...legacy, threads: [third, second, first] };
    const result = store.importInventory(complete, {
      ...candidate,
      threads: [...candidate.threads, third],
    });
    eq(result.ok && result.inserted, 1);
    eq(store.get(first.issue)?.owner, "steward");
    eq(store.get(third.issue)?.owner, "legacy");
  } finally {
    db.close();
    Deno.removeSync(path);
  }
});

Deno.test("別の取込で識別子が衝突したら先行行も取り消し、旧記録を保持", () => {
  const m = new MockServices();
  try {
    const initial = { ...legacy, threads: [first] };
    eq(m.threads.import(initial, initial).ok, true);
    const third = { ...second, issue: 900003, thread: "thread-3" };
    for (
      const patch of [
        { thread: first.thread },
        { reports: ["report-1"] },
        { requests: [first.requests[0]] },
        { replies: [first.replies[1]] },
        { issue: first.issue },
      ]
    ) {
      const input = { ...legacy, threads: [second, { ...third, ...patch }] };
      eq(m.threads.import(input, input).ok, false);
      eq(m.threads.get(second.issue), null);
      eq(m.switchOwner(second.issue, "legacy"), false);
      eq(m.threads.get(third.issue), null);
    }
    const foreign = { ...legacy, account: "bot-2", threads: [second] };
    eq(m.threads.import(foreign, foreign).ok, false);
    eq(m.threads.import(legacy, { ...candidate, scope: "unknown" }).ok, false);
    eq(m.threads.get(second.issue), null);
    eq(m.threads.get(first.issue)?.thread, first.thread);
    eq(m.threads.import(legacy, candidate).ok, true);
  } finally {
    m.close();
  }
});

Deno.test("移行済みの案件が丸ごと欠落しても再登録で処理済み返信や依頼を復活させない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let db = new DatabaseSync(path);
  try {
    const store = new LegacyStore(db);
    eq(store.import(legacy, candidate).ok, true);
    eq(store.switchOwner(first.issue, "legacy", 0), true);
    eq(store.complete(first.issue, "steward", 1, "reply-2"), true);
    eq(store.complete(first.issue, "steward", 1, "request-1"), true);
    db.exec(`DELETE FROM inherited_completions WHERE issue=900001;
       DELETE FROM inherited WHERE issue=900001; DELETE FROM handoffs WHERE issue=900001;
       DELETE FROM legacy WHERE issue=900001`);
    db.close();
    db = new DatabaseSync(path);
    const reopened = new LegacyStore(db);
    const other = { ...second, issue: 900003, thread: "thread-3" };
    for (
      const row of [first, { ...other, thread: first.thread }, {
        ...other,
        issue: first.issue,
      }, { ...other, replies: first.replies }]
    ) {
      const batch = { ...legacy, threads: [row] };
      eq(reopened.import(batch, batch).ok, false);
    }
    eq(reopened.import(legacy, candidate).ok, false);
    eq(reopened.get(first.issue), null);
    eq(reopened.get(other.issue), null);
    eq(reopened.get(second.issue)?.generation, 0);
  } finally {
    db.close();
    Deno.removeSync(path);
  }
});

Deno.test("登録台帳への初回移行は完了状態を保持し、以後は消失や整合した別名差し替えを拒否", () => {
  for (
    const mutation of [
      "DELETE FROM handoff_registrations WHERE issue=900001",
      "UPDATE handoffs SET original=replace(original,'thread-1','thread-9') WHERE issue=900001; UPDATE legacy SET thread='thread-9' WHERE issue=900001",
    ]
  ) {
    const db = new DatabaseSync(":memory:");
    try {
      const old = new LegacyStore(db);
      eq(old.import(legacy, candidate).ok, true);
      eq(old.complete(first.issue, "legacy", 0, "reply-2"), true);
      db.exec("DROP TRIGGER record_handoff;DROP TABLE handoff_registrations");
      const upgraded = new LegacyStore(db);
      eq(upgraded.get(first.issue)?.replies[1].state, "handled");
      eq(upgraded.import(legacy, candidate).ok, true);
      db.exec(mutation);
      const reopened = new LegacyStore(db);
      eq(reopened.get(first.issue), null);
      eq(reopened.switchOwner(first.issue, "legacy", 0), false);
      eq(reopened.import(legacy, candidate).ok, false);
    } finally {
      db.close();
    }
  }
});

Deno.test("既に新規 Discord 宛先がある場合は旧台帳の部分登録を残さない", () => {
  const m = new MockServices(), q = new Queue();
  try {
    q.outbox.reserve(second.issue, "progress", ["discord"], "{}");
    q.outbox.drain(m);
    eq(m.threads.import(legacy, candidate).ok, false);
    eq(m.threads.get(first.issue), null);
    eq(m.threads.get(second.issue), null);
    eq(m.effects().length, 1);
  } finally {
    m.close();
    q.close();
  }
});

Deno.test("復旧時に継承行の欠落・入替・余分な行・世代矛盾があれば処理と移管を保留", () => {
  for (
    const sql of [
      "DELETE FROM inherited WHERE ref='reply-2'",
      "DELETE FROM inherited WHERE ref='report-2'",
      "UPDATE inherited SET position=7 WHERE ref='reply-2'",
      "UPDATE inherited SET pending=1 WHERE ref='request-2'",
      "UPDATE inherited SET pending=0 WHERE ref='reply-3'",
      "UPDATE inherited SET pending=2 WHERE ref='request-1'",
      "INSERT INTO inherited VALUES('reply-9',900001,'reply',3,0)",
      "UPDATE legacy SET thread='thread-99' WHERE issue=900001",
      "UPDATE handoffs SET generation=1 WHERE issue=900001",
      "UPDATE handoffs SET original='{' WHERE issue=900001",
    ]
  ) {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new LegacyStore(db);
      eq(store.import(legacy, candidate).ok, true);
      if (sql.includes("DELETE FROM inherited WHERE ref='reply-2'")) {
        eq(store.complete(first.issue, "legacy", 0, "reply-2"), true);
      }
      db.exec(sql);
      const reopened = new LegacyStore(db);
      eq(reopened.get(first.issue), null);
      eq(reopened.import(legacy, candidate).ok, false);
      eq(reopened.complete(first.issue, "legacy", 0, "request-1"), false);
      eq(reopened.switchOwner(first.issue, "legacy", 0), false);
      eq(reopened.switchOwner(first.issue, "legacy", 1), false);
      eq(reopened.get(second.issue)?.owner, "legacy");
    } finally {
      db.close();
    }
  }
});

Deno.test("切り戻し後の返信や依頼の進捗だけが巻き戻る、または未処理分が消える場合は移管を止める", () => {
  for (
    const mutation of [
      "UPDATE inherited SET pending=1 WHERE ref='reply-2'",
      "UPDATE inherited SET pending=0 WHERE ref='reply-3'",
      "UPDATE inherited SET pending=0 WHERE ref='request-1'",
      "DELETE FROM inherited_completions",
      "UPDATE inherited_completions SET generation=3",
      "UPDATE inherited_completions SET ref='reply-3'",
      "UPDATE inherited SET pending=1 WHERE ref='reply-2'; DELETE FROM inherited_completions",
    ]
  ) {
    const db = new DatabaseSync(":memory:");
    try {
      const threads = new LegacyStore(db);
      const id = first.issue;
      eq(threads.import(legacy, candidate).ok, true);
      eq(threads.switchOwner(id, "legacy", 0), true);
      eq(threads.complete(id, "steward", 1, "reply-2"), true);
      eq(threads.switchOwner(id, "steward", 1), true);
      db.exec(mutation);
      const restart = new LegacyStore(db);
      eq(restart.get(id), null);
      eq(restart.complete(id, "legacy", 2, "reply-2"), false);
      eq(restart.switchOwner(id, "legacy", 2), false);
      eq(restart.import(legacy, candidate).ok, false);
      eq(restart.get(second.issue)?.generation, 0);
    } finally {
      db.close();
    }
  }
});

Deno.test("旧台帳の完了を世代不明のまま一度だけ移行し、その後の完了と混同しない", () => {
  const db = new DatabaseSync(":memory:");
  const issue = first.issue;
  try {
    const old = new LegacyStore(db);
    eq(old.import(legacy, candidate).ok, true);
    eq(old.switchOwner(issue, "legacy", 0), true);
    eq(old.complete(issue, "steward", 1, "request-1"), true);
    eq(old.complete(issue, "steward", 1, "reply-2"), true);
    db.exec(
      "DROP TABLE inherited_completions; ALTER TABLE handoffs DROP COLUMN completed",
    );
    const upgraded = new LegacyStore(db);
    eq(upgraded.import(legacy, candidate).ok, true);
    eq(upgraded.complete(issue, "steward", 1, "reply-2"), false);
    eq(upgraded.switchOwner(issue, "steward", 1), true);
    eq(upgraded.complete(issue, "legacy", 2, "reply-3"), true);
    eq(
      db.prepare(
        "SELECT count(*) AS n FROM inherited_completions WHERE generation IS NULL",
      ).get()?.n,
      2,
    );
    eq(
      db.prepare(
        "SELECT generation FROM inherited_completions WHERE ref='reply-3'",
      ).get()?.generation,
      2,
    );
    eq(
      new LegacyStore(db).get(issue)?.replies.every((r) =>
        r.state === "handled"
      ),
      true,
    );
    db.exec("UPDATE inherited SET pending=1 WHERE ref='request-1'");
    eq(new LegacyStore(db).get(issue), null);
    db.exec("DROP TABLE inherited_completions");
    let held = false;
    try {
      new LegacyStore(db);
    } catch {
      held = true;
    }
    eq(held, true);
  } finally {
    db.close();
  }
});

Deno.test("完了証拠の保存失敗は呼び出し側がコミットしても状態と件数を一括で戻す", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const t = new LegacyStore(db);
    eq(t.import(legacy, candidate).ok, true);
    db.exec(
      "CREATE TRIGGER fail_ack BEFORE UPDATE OF completed ON handoffs BEGIN SELECT RAISE(ABORT,'fixture'); END; BEGIN IMMEDIATE",
    );
    let failed = false;
    try {
      t.complete(first.issue, "legacy", 0, "reply-2");
    } catch {
      failed = true;
    }
    eq(failed, true);
    eq(db.isTransaction, true);
    db.exec("COMMIT; DROP TRIGGER fail_ack");
    eq(
      db.prepare("SELECT count(*) AS n FROM inherited_completions").get()?.n,
      0,
    );
    eq(t.get(first.issue)?.replies[1].state, "pending");
    eq(t.complete(first.issue, "legacy", 0, "reply-2"), true);
    eq(t.switchOwner(first.issue, "legacy", 0), true);
    eq(t.complete(first.issue, "steward", 1, "reply-3"), true);
    db.exec("UPDATE inherited_completions SET generation=1-generation");
    eq(t.get(first.issue), null);
  } finally {
    db.close();
  }
});
