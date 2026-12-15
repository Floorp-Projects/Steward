import { DatabaseSync } from "node:sqlite";
import {
  type Adapter,
  BeforeDispatch,
  MockServices,
  NotSent,
  type Operation,
} from "./outbox.ts";
import { Queue } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("外部成功・受領記録なしは再起動と切り戻し後も照合だけ。別案件は進行", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const local = dir + "/queue.sqlite", remote = dir + "/mock.sqlite";
  let q = new Queue(local), m = new MockServices(remote);
  try {
    eq(m.importThread(11, "A", "report", "request"), true);
    eq(m.switchOwner(11, "legacy"), true);
    q.outbox.reserve(11, "first", ["discord"], "{}");
    q.outbox.reserve(11, "second", ["discord"], "{}");
    m.loseReceipt = "discord";
    q.outbox.drain(m);
    eq(m.receipts().length, 0);
    eq(m.effects().length, 1);
    const [lost] = q.outbox.pending();
    eq(lost.tries, 1);
    eq(lost.uncertain, true);
    q.close();
    m.close();
    q = new Queue(local);
    m = new MockServices(remote);
    const calls: number[] = [];
    const adapter: Adapter = {
      lookup: (key, op) => m.lookup(key, op),
      apply(key, op) {
        calls.push(op.id);
        return m.apply(key, op);
      },
    };
    q.outbox.reserve(22, "other", ["discord"], "{}");
    for (let i = 0; i < 4; i++) q.outbox.drain(adapter);
    eq(calls.length, 1);
    eq(q.outbox.pending().length, 2);
    eq(q.outbox.pending()[0].tries, 1);
    eq(q.outbox.pending()[1].tries, 0);
    eq(q.outbox.retry(lost.id), 0);
    eq(m.switchOwner(11, "steward"), true);
    const effect = m.effects()[0];
    eq(m.confirm(lost, Number(m.effects()[1].id)), false);
    eq(m.confirm({ ...lost, payload: "other" }, Number(effect.id)), false);
    eq(m.confirm(lost, Number(effect.id)), true);
    q.outbox.drain(adapter);
    eq(q.outbox.pending().length, 1);
    eq(q.outbox.pending()[0].event, "second");
    eq(m.effects().length, 2);
    eq(m.switchOwner(11, "legacy"), true);
    q.outbox.drain(adapter);
    eq(m.switchOwner(11, "steward"), true);
    q.outbox.drain(adapter);
    eq(q.outbox.pending().length, 0);
    eq(calls.includes(lost.id), false);
    eq(
      m.effects().filter((x) => x.ref === "discord/thread/A").map((x) =>
        x.event
      ).join(),
      "first,second",
    );
    eq(m.receipts().length, 3);
  } finally {
    q.close();
    m.close();
    Deno.removeSync(local);
    Deno.removeSync(remote);
    Deno.removeSync(dir);
  }
});

Deno.test("送信中断の旧記録は上限でも照合。未送信を確認するまで再送不可", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  try {
    q.outbox.reserve(1, "opened", ["discord"], "{}");
    const db = new DatabaseSync(path);
    db.exec("UPDATE operations SET tries=3, error=NULL");
    db.close();
    let calls = 0;
    const adapter: Adapter = {
      lookup() {
        throw Error("offline");
      },
      apply() {
        calls++;
        return "sent";
      },
    };
    q.outbox.drain(adapter);
    const op = q.outbox.pending()[0];
    eq(op.uncertain, true);
    eq(q.outbox.retry(op.id), 0);
    adapter.lookup = () => ({ kind: "unknown" });
    q.outbox.drain(adapter);
    eq(calls, 0);
    adapter.lookup = () => ({ kind: "absent" });
    q.outbox.drain(adapter);
    eq(q.outbox.retry(op.id), 1);
    q.outbox.drain(adapter);
    eq(calls, 1);
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("別接続から送信途中の操作を再送しない。緊急停止中は照合も開始しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const a = new Queue(path), b = new Queue(path);
  try {
    let sends = 0, reads = 0;
    const adapter: Adapter = {
      lookup() {
        reads++;
        return { kind: "unknown" };
      },
      apply(_key: string, op: Operation) {
        sends++;
        eq(b.outbox.pending()[0].uncertain, true);
        if (sends === 1) b.outbox.drain(adapter);
        return "receipt/" + op.id;
      },
    };
    a.outbox.reserve(1, "opened", ["discord"], "{}");
    a.setMode("emergency");
    b.outbox.drain(adapter);
    eq(sends, 0);
    a.setMode("running");
    a.outbox.drain(adapter);
    eq(sends, 1);
    eq(reads, 1);
    eq(a.outbox.pending().length, 0);
  } finally {
    a.close();
    b.close();
    Deno.removeSync(path);
  }
});

for (const result of ["absent", "confirmed"] as const) {
  Deno.test(
    "旧 DB の遅延照合で再試行後の同じ試行回数を上書きしない " + result,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE operations(
      id INTEGER PRIMARY KEY AUTOINCREMENT, issue INTEGER, target TEXT, event TEXT,
      payload TEXT, tries INTEGER DEFAULT 0, receipt TEXT, error TEXT);
      INSERT INTO operations VALUES(1,1,'discord','opened','{}',3,NULL,NULL);
      INSERT INTO operations VALUES(2,2,'discord','opened','{}',1,'done',NULL);`);
      db.close();
      let sends = 0, retried = 0;
      const apply = () => {
        if (++sends < 3) throw new NotSent();
        throw Error("lost response");
      };
      try {
        const a = new Queue(path), b = new Queue(path);
        try {
          a.outbox.drain({
            lookup(_key, op) {
              // While A awaits its answer, B starts a fresh budget and reaches try 3 again.
              const worker: Adapter = {
                lookup: () => ({ kind: "absent" }),
                apply,
              };
              b.outbox.drain(worker);
              retried = Number(b.outbox.retry(op.id));
              for (let i = 0; i < 3; i++) b.outbox.drain(worker);
              return result === "absent"
                ? { kind: "absent" }
                : { kind: "confirmed", receipt: "stale" };
            },
            apply,
          });
          eq(retried, 1);
          eq(sends, 3);
        } finally {
          a.close();
          b.close();
        }
        const q = new Queue(path);
        try {
          const pending = q.outbox.pending();
          eq(pending.length, 1);
          eq(pending[0].id, 1);
          eq(pending[0].tries, 3);
          eq(pending[0].uncertain, true);
          eq(q.outbox.retry(1), 0);
          q.outbox.drain({ lookup: () => ({ kind: "unknown" }), apply });
          eq(q.outbox.pending().length, 1);
          q.outbox.drain({
            lookup: () => ({ kind: "confirmed", receipt: "current" }),
            apply,
          });
          eq(q.outbox.pending().length, 0);
          eq(sends, 3);
        } finally {
          q.close();
        }
      } finally {
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("取り下げた GitHub 予約は成否不明なら照合のみ、未送信確定後も再生しない", () => {
  const q = new Queue();
  let calls = 0, reads = 0;
  const adapter: Adapter = {
    lookup() {
      reads++;
      return { kind: "unknown" };
    },
    apply() {
      calls++;
      throw Error("no receipt");
    },
  };
  try {
    q.outbox.reserve(1, "reporter", ["github"], "{}");
    q.outbox.reserve(1, "qa", ["github"], "{}");
    q.outbox.drain(adapter);
    q.outbox.withdrawGitHub(1);
    eq(q.outbox.pending().length, 1);
    q.outbox.drain(adapter);
    eq(reads, 1);
    eq(calls, 1);
    adapter.lookup = () => ({ kind: "absent" });
    q.outbox.drain(adapter);
    q.outbox.drain(adapter);
    eq(q.outbox.pending().length, 0);
    eq(calls, 1);
  } finally {
    q.close();
  }
});

Deno.test("送信開始前に取り下げた予約は古い一覧から実行できない", () => {
  const q = new Queue();
  const sent: string[] = [];
  try {
    q.outbox.reserve(1, "progress", ["jira", "github", "discord"], "{}");
    q.outbox.drain({
      apply(_key, op) {
        sent.push(op.target);
        if (op.target === "jira") q.outbox.withdrawGitHub(1);
        return "confirmed";
      },
      lookup() {
        return { kind: "unknown" };
      },
    });
    eq(sent.join(), "jira,discord");
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
  }
});

for (
  const result of ["sent", "absent", "lookup", "not-sent", "before", "queued"]
) {
  Deno.test(
    "別接続で変更された配送予約に以前の結果を付けない " + result,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const q = new Queue(path), db = new DatabaseSync(path);
      try {
        q.outbox.reserve(19, "notice", ["discord"], "original");
        const change = () =>
          db.prepare("UPDATE operations SET payload='different' WHERE issue=19")
            .run();
        let calls = 0;
        const adapter: Adapter = {
          apply() {
            calls++;
            if (result === "lookup" || result === "absent") throw Error("lost");
            change();
            if (result === "not-sent") throw new NotSent("refused");
            if (result === "before") throw new BeforeDispatch("cancelled");
            return "old";
          },
          lookup() {
            change();
            return result === "absent"
              ? { kind: "absent" }
              : { kind: "confirmed", receipt: "old" };
          },
        };
        if (result === "queued") {
          await q.outbox.drainRoutes(() => {
            change();
            return adapter;
          });
        } else q.outbox.drain(adapter);
        if (result === "lookup" || result === "absent") q.outbox.drain(adapter);
        const [left] = q.outbox.pending();
        eq(calls, result === "queued" ? 0 : 1);
        eq(left?.payload, "different");
        eq(left?.uncertain, result !== "queued");
        eq(left?.tries, result === "queued" ? 0 : 1);
      } finally {
        db.close();
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("大量の配信保留中にも停止を受け付けて後続の送信枠を消費しない", async () => {
  const q = new Queue();
  try {
    for (let i = 1; i <= 200; i++) q.outbox.reserve(i, "case", ["jira"], "{}");
    let seen = 0;
    const controller = new AbortController();
    await q.outbox.drainRoutes(
      () => {
        if (++seen === 1) setTimeout(() => controller.abort(), 0);
        return undefined;
      },
      false,
      "jira",
      () => controller.signal.aborted,
    );
    eq(seen > 0 && seen < 200, true);
    eq(q.outbox.pending().every((op) => op.tries === 0), true);
  } finally {
    q.close();
  }
});

Deno.test("配信ページの境界でも照合待ちを飛び越さず、追加分は次回の巡回で処理する", async () => {
  const q = new Queue();
  try {
    q.outbox.reserve(
      1,
      "knowledge",
      ["confluence"],
      JSON.stringify({ feature: "tabs" }),
    );
    q.outbox.reserve(2, "first", ["confluence"], "{}");
    for (let i = 3; i <= 150; i++) {
      q.outbox.reserve(i, "case", ["confluence"], "{}");
    }
    q.outbox.reserve(
      151,
      "knowledge",
      ["confluence"],
      JSON.stringify({ feature: "tabs" }),
    );
    q.outbox.reserve(2, "second", ["confluence"], "{}");
    q.outbox.reserve(152, "last", ["confluence"], "{}");
    const sent: number[] = [];
    const adapter = {
      lookup: () => ({ kind: "unknown" } as const),
      apply: (_key: string, op: Operation) => {
        if (op.issue === 1) q.outbox.reserve(153, "new", ["confluence"], "{}");
        if (op.issue <= 2) throw Error("no receipt");
        sent.push(op.issue);
        return "ack/" + op.id;
      },
    };
    await q.outbox.drainRoutes(() => adapter, true, "confluence");
    eq(sent.length, 149);
    eq(sent.at(-1), 152);
    eq(q.outbox.pending().map((op) => op.tries).join(), "1,1,0,0,0");
    await q.outbox.drainRoutes(() => adapter, true, "confluence");
    eq(sent.at(-1), 153);
    eq(q.outbox.pending().map((op) => op.tries).join(), "1,1,0,0");
  } finally {
    q.close();
  }
});
