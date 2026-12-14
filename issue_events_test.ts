import { opened, sample } from "./demo.ts";
import { observeHumanState } from "./issue_events.ts";
import { MockServices } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const close = {
  repo: REPO,
  issue: 1,
  actor: "human",
  state: "closed",
  revision: 10,
} as const;
const reopen = { ...close, state: "open", revision: 11 } as const;

Deno.test("人間の Close を優先し、再発は提案だけを残す。古い操作と Bot の通知を無視", () => {
  const q = new Queue(),
    w = new Worker(q, new MockGVisor()),
    m = new MockServices();
  try {
    q.receive(opened(1));
    w.stop(w.start()!, "attempt-1", { stage: "reporter", reason: "version" });
    for (
      const event of [{ ...close, actor: "bot" as const }, {
        ...close,
        repo: "other",
      }, { ...close, revision: 0 }]
    ) {
      eq(observeHumanState(q, w, event), false);
    }
    eq(q.get(1)?.stage, "reporter");
    eq(observeHumanState(q, w, close), true);
    eq(q.get(1)?.stage, "closed");
    eq(q.get(1)?.hold, "human-closed");
    eq(q.reopen(1, "regression", "regression"), false);
    eq(q.reopen(1, "regression", "regression"), false);
    eq(q.history().filter((h) => h.event === "reopen-proposed").length, 1);
    eq(q.answer(1, "delayed"), false);
    eq(observeHumanState(q, w, { ...reopen, revision: 9 }), false);
    eq(observeHumanState(q, w, reopen), true);
    eq(observeHumanState(q, w, close), false);
    eq(q.get(1)?.stage, "queued");
    eq(q.history().filter((h) => h.event === "human-reopened").length, 1);
    q.outbox.drain(m);
    eq(m.effects().some((e) => e.ref === "github/1"), false);
  } finally {
    q.close();
    m.close();
  }
});

Deno.test("作業中の人間の Close は環境削除まで枠を維持し、再起動後も旧 QA に進めない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const host = new MockGVisor();
  let q = new Queue(path), w = new Worker(q, host);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const job = w.start()!;
    host.confirm = false;
    eq(w.stop(job, "saved", { stage: "qa", sha: sample.sha }), false);
    eq(observeHumanState(q, w, close), true);
    eq(q.get(1)?.stage, "working");
    eq(w.start(), null);
    q.close();
    q = new Queue(path);
    w = new Worker(q, host);
    eq(observeHumanState(q, w, close), false);
    host.confirm = true;
    eq(w.recover(), true);
    eq(q.get(1)?.stage, "closed");
    eq(q.get(1)?.checkpoint, "saved");
    eq(q.outbox.pending().some((op) => op.target === "github"), false);
    eq(w.start()?.issue, 2);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("終了確認待ちの人間による再開は削除後のみ反映し、機密と担当済みは対象外", () => {
  const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
  try {
    q.receive(opened(1));
    q.receive(opened(2), false, "hidden", "security");
    q.receive(opened(3), false, "assigned", "assigned");
    for (const issue of [2, 3, 4]) {
      eq(observeHumanState(q, w, { ...close, issue }), false);
    }
    w.start();
    host.confirm = false;
    eq(observeHumanState(q, w, close), true);
    eq(observeHumanState(q, w, reopen), true);
    eq(q.get(1)?.stage, "working");
    eq(w.start(), null);
    host.confirm = true;
    eq(w.recover(), true);
    eq(q.get(1)?.stage, "queued");
    eq(q.get(1)?.hold, null);
    eq(
      q.history().slice(-2).map((row) => row.event).join(),
      "human-closed,human-reopened",
    );
    eq(q.outbox.pending().some((o) => o.target === "github"), false);
  } finally {
    q.close();
  }
});
