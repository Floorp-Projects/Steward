import {
  type AsyncAdapter,
  type Lookup,
  MockServices,
  NotSent,
} from "./outbox.ts";
import { Queue } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

// Release a real promise from a second SQLite connection, without timers or network I/O.
async function shared(
  run: (a: Queue, b: Queue, path: string) => Promise<void>,
) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const a = new Queue(path), b = new Queue(path);
  try {
    await run(a, b, path);
  } finally {
    a.close();
    b.close();
    Deno.removeSync(path);
  }
}

Deno.test("送信中に別接続で照合し、応答喪失と再起動後も同じ操作は再送しない", async () => {
  const m = new MockServices();
  try {
    await shared(async (a, b, path) => {
      a.outbox.reserve(1, "first", ["discord"], "{}");
      a.outbox.reserve(1, "second", ["discord"], "{}");
      a.outbox.reserve(2, "other", ["discord"], "{}");
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const sends: string[] = [], lookups: string[] = [];
      const adapter: AsyncAdapter = {
        lookup(key, op) {
          lookups.push(key);
          return Promise.resolve(m.lookup(key, op));
        },
        async apply(key, op) {
          sends.push(op.event);
          if (op.event === "first") {
            entered.resolve();
            await resume.promise;
            m.loseReply = "discord";
          }
          return m.apply(key, op);
        },
      };
      const flight = a.outbox.drainAsync(adapter);
      await entered.promise;
      const [first] = b.outbox.pending();
      eq(first.uncertain, true);
      eq(first.tries, 1);
      await b.outbox.drainAsync(adapter);
      eq(sends.join(), "first,other");
      eq(lookups.length, 1);
      b.setMode("emergency");
      resume.resolve();
      await flight;
      eq(m.effects().length, 2);
      eq(b.outbox.pending().length, 2);
      const restarted = new Queue(path);
      try {
        await restarted.outbox.drainAsync(adapter);
        eq(lookups.length, 1);
        restarted.setMode("running");
        await restarted.outbox.drainAsync(adapter);
        eq(lookups.length, 2);
        eq(lookups[0], lookups[1]);
        eq(sends.join(), "first,other,second");
        eq(m.effects().length, 3);
        eq(restarted.outbox.pending().length, 0);
      } finally {
        restarted.close();
      }
    });
  } finally {
    m.close();
  }
});

Deno.test("外部反映後、応答前にローカル接続を閉じて再起動しても受領照合だけを行う", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const m = new MockServices();
  const reply = Promise.withResolvers<string>();
  let q = new Queue(path);
  try {
    q.outbox.reserve(1, "report", ["discord"], "{}");
    let sends = 0, reads = 0;
    const api: AsyncAdapter = {
      apply(key, op) {
        sends++;
        m.apply(key, op);
        return reply.promise;
      },
      lookup(key, op) {
        reads++;
        return Promise.resolve(m.lookup(key, op));
      },
    };
    const original = q.outbox.drainAsync(api);
    eq(m.effects().length, 1);
    q.close();
    q = new Queue(path);
    eq(q.outbox.pending()[0].uncertain, true);
    await q.outbox.drainAsync(api);
    reply.reject(Error("response lost"));
    await original;
    await q.outbox.drainAsync(api);
    eq(reads, 1);
    eq(sends, 1);
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
    m.close();
    Deno.removeSync(path);
  }
});

Deno.test("応答待ちの緊急停止では着手済みの受領だけを保存し、次の送信・照合を止める", async () => {
  await shared(async (a, b) => {
    a.outbox.reserve(1, "first", ["jira"], "{}");
    a.outbox.reserve(1, "later", ["github", "discord"], "{}");
    const receipt = Promise.withResolvers<string>();
    const sent: string[] = [];
    const api: AsyncAdapter = {
      lookup: () => ({ kind: "unknown" }),
      apply(_key, op) {
        sent.push(op.target);
        return op.target === "jira" ? receipt.promise : "confirmed";
      },
    };
    const flight = a.outbox.drainAsync(api);
    eq(sent.join(), "jira");
    b.setMode("emergency");
    receipt.resolve("jira/1");
    await flight;
    eq(sent.join(), "jira");
    eq(b.outbox.pending().length, 2);
    eq(b.outbox.pending().every((op) => op.tries === 0), true);
    b.setMode("running");
    await b.outbox.drainAsync(api);
    eq(sent.join(), "jira,github,discord");
  });
});

Deno.test("待機中に別接続が照合済みの操作は古い一覧から再照合しない", async () => {
  await shared(async (a, b) => {
    a.outbox.reserve(1, "first", ["discord"], "{}");
    a.outbox.reserve(2, "second", ["jira"], "{}");
    const answer = Promise.withResolvers<Lookup>();
    const reads: number[] = [];
    const adapter: AsyncAdapter = {
      apply: () => Promise.reject(Error("timeout")),
      lookup(_key, op) {
        reads.push(op.issue);
        return answer.promise;
      },
    };
    await a.outbox.drainAsync(adapter);
    const pending = a.outbox.drainAsync(adapter);
    eq(reads.join(), "1");
    b.outbox.drain({
      lookup: () => ({ kind: "confirmed", receipt: "observed" }),
      apply: () => {
        throw Error("unexpected send");
      },
    });
    answer.resolve({ kind: "absent" });
    await pending;
    eq(reads.join(), "1");
    eq(a.outbox.pending().length, 0);
  });
});

Deno.test("取り下げは送信直前にも再確認し、照合待ちに判明した未送信も再生しない", async () => {
  await shared(async (a, b) => {
    a.outbox.reserve(1, "old", ["github"], "{}");
    a.outbox.reserve(2, "queued", ["github"], "{}");
    const response = Promise.withResolvers<string>();
    const evidence = Promise.withResolvers<Lookup>();
    const sent: number[] = [];
    let reads = 0;
    const api: AsyncAdapter = {
      apply(_key, op) {
        sent.push(op.issue);
        return response.promise;
      },
      lookup() {
        reads++;
        return evidence.promise;
      },
    };
    const first = a.outbox.drainAsync(api);
    eq(sent.join(), "1");
    b.outbox.withdrawGitHub(2);
    response.reject(Error("timeout"));
    await first;
    eq(sent.join(), "1");
    const lookup = a.outbox.drainAsync(api);
    eq(reads, 1);
    b.outbox.withdrawGitHub(1);
    evidence.resolve({ kind: "absent" });
    await lookup;
    await b.outbox.drainAsync(api);
    eq(reads, 1);
    eq(sent.join(), "1");
    eq(b.outbox.pending().length, 0);
  });
});

Deno.test("照合の例外や空の受領値では再送せず、不着確定の次の配信でのみ再試行", async () => {
  const q = new Queue();
  try {
    q.outbox.reserve(1, "first", ["confluence"], "{}");
    q.outbox.reserve(1, "later", ["confluence"], "{}");
    const keys: string[] = [];
    const api: AsyncAdapter = {
      apply(key) {
        keys.push(key);
        return Promise.resolve(keys.length === 1 ? " " : "confirmed");
      },
      lookup: () => Promise.reject(new NotSent()),
    };
    await q.outbox.drainAsync(api);
    await q.outbox.drainAsync(api);
    eq(q.outbox.pending()[0].uncertain, true);
    api.lookup = () => Promise.resolve({ kind: "confirmed", receipt: "" });
    await q.outbox.drainAsync(api);
    eq(q.outbox.pending()[0].uncertain, true);
    api.lookup = () => Promise.resolve({ kind: "absent" });
    await q.outbox.drainAsync(api);
    eq(keys.length, 1);
    eq(q.outbox.pending()[0].uncertain, false);
    await q.outbox.drainAsync(api);
    eq(keys.length, 3);
    eq(keys[0], keys[1]);
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
  }
});

Deno.test("再試行の世代が変われば、同じ試行回数でも遅れて届いた照合結果は無効", async () => {
  await shared(async (a, b) => {
    a.outbox.reserve(1, "first", ["discord"], "{}");
    const answer = Promise.withResolvers<Lookup>();
    const api: AsyncAdapter = {
      apply: (_key, op) =>
        Promise.reject(op.tries < 3 ? new NotSent() : Error("timeout")),
      lookup: () => answer.promise,
    };
    for (let i = 0; i < 3; i++) await a.outbox.drainAsync(api);
    const [old] = a.outbox.pending();
    eq(old.uncertain, true);
    const delayed = a.outbox.drainAsync(api);
    await b.outbox.drainAsync({ ...api, lookup: () => ({ kind: "absent" }) });
    eq(b.outbox.retry(old.id), 1);
    for (let i = 0; i < 3; i++) await b.outbox.drainAsync(api);
    answer.resolve({ kind: "confirmed", receipt: "stale" });
    await delayed;
    const [current] = a.outbox.pending();
    eq(current.tries, old.tries);
    eq(current.generation, old.generation + 1);
    eq(current.uncertain, true);
  });
});

Deno.test("ページ途中の接続終了後に成功応答が到着しても旧接続は巡回を続けない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    for (let i = 1; i <= 70; i++) {
      q.outbox.reserve(i, "report", ["discord"], "{}");
    }
    const reply = Promise.withResolvers<string>();
    let calls = 0;
    const flight = q.outbox.drainAsync({
      apply() {
        calls++;
        return reply.promise;
      },
      lookup: () => ({ kind: "unknown" }),
    });
    eq(calls, 1);
    q.close();
    q = new Queue(path);
    reply.resolve("late");
    await flight;
    eq(calls, 1);
    const rows = q.outbox.pending("discord");
    eq(rows.length, 70);
    eq(rows[0].uncertain, true);
    eq(rows.slice(1).every((o) => o.tries === 0), true);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
