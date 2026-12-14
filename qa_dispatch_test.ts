import { opened, sample } from "./demo.ts";
import { deliverConfigured } from "./delivery.ts";
import { Queue } from "./queue.ts";
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw Error("Expected " + expected + " got " + actual);
  }
}
const signal = new AbortController().signal;
function propose(q: Queue, sha = sample.sha) {
  const job = q.claim()!;
  q.release(job, "branch", { stage: "qa", sha });
  eq(q.expect(job.issue, sha, sample.run), true);
}
const github = (q: Queue) =>
  q.outbox.pending().filter((o) => o.target === "github");
for (const source of ["ci", "qa"]) {
  Deno.test(
    "失敗した旧PR予約が再修正後の最新案を止めない " + source,
    async () => {
      const q = new Queue();
      try {
        q.receive(opened(1));
        propose(q);
        eq(q.result(1, { ...sample, [source]: "failed" }), "queued");
        eq(github(q).length, 0);
        const sha = "b".repeat(40);
        const next = q.claim()!;
        q.release(next, "branch", { stage: "qa", sha });
        const sent: string[] = [];
        await deliverConfigured(q, () => ({
          proposal: {
            lookup: () => ({ kind: "unknown" }),
            apply: (key, op) => {
              sent.push(JSON.parse(op.payload).job.sha);
              return key;
            },
          },
        }), signal);
        eq(sent.join(), sha);
      } finally {
        q.close();
      }
    },
  );
}
Deno.test("失敗時の旧PRが不確実なら照合だけを行い、確定不着でも復活させない", async () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    propose(q);
    let sent = 0;
    const pass = () =>
      deliverConfigured(q, () => ({
        proposal: {
          lookup: () => ({ kind: "absent" }),
          apply: () => {
            sent++;
            throw Error("lost");
          },
        },
      }), signal);
    await pass();
    eq(q.result(1, { ...sample, ci: "failed" }), "queued");
    eq(github(q)[0].uncertain, true);
    await pass();
    await pass();
    eq(sent, 1);
    eq(github(q).length, 0);
  } finally {
    q.close();
  }
});
Deno.test("マージ確認後の完了処理が未送信の PR を発行しない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    propose(q);
    eq(q.result(1, sample), "review");
    eq(q.finish(1, sample.sha), true);
    eq(github(q).map((o) => o.event).join(), "closed");
  } finally {
    q.close();
  }
});

Deno.test("再起動で旧DBの未送信案だけを退け、照合中の案を失わない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    propose(q);
    const [old] = github(q);
    eq(q.result(1, { ...sample, qa: "failed" }), "queued");
    q.outbox.reserve(1, "qa", ["github"], old.payload);
    eq(github(q).length, 1);
    q.close();
    q = new Queue(path);
    eq(github(q).length, 0);
    const next = q.claim()!;
    q.release(next, "branch", { stage: "qa", sha: "b".repeat(40) });
    q.outbox.drain({
      lookup: () => ({ kind: "unknown" }),
      apply: () => {
        throw Error("unknown");
      },
    });
    q.close();
    q = new Queue(path);
    eq(github(q)[0].uncertain, true);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("最終保存前の停止・再開で古い正式判定を無効化", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    propose(q);
    const revision = q.revision(1), mode = q.modeRevision();
    q.requestMode("emergency");
    q.requestMode("running");
    eq(q.result(1, sample, undefined, revision, mode), "ignored");
    eq(q.get(1)?.stage, "qa");
  } finally {
    q.close();
  }
});
