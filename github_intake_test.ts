import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { MockServices } from "./outbox.ts";
import { opened, sample } from "./demo.ts";
import { snapshot } from "./controls.ts";
import { metrics } from "./metrics.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error(`expected ${b}, got ${a}`);
}
const at = "2026-12-10T12:00:00Z",
  next = "2026-12-10T12:00:02Z",
  later = "2026-12-10T12:01:00Z";
const start = {
  issue: 1,
  delivery: "a",
  action: "opened",
  state: "open",
  assigned: false,
  updatedAt: at,
} as const;
const state = {
  issue: 1,
  state: "open",
  assigned: false,
  updatedAt: at,
  author: "User",
} as const;
const closed = {
  ...start,
  action: "closed",
  delivery: "b",
  state: "closed",
  updatedAt: next,
} as const;
const assigned = {
  ...start,
  action: "assigned",
  delivery: "c",
  assigned: true,
  updatedAt: next,
} as const;

Deno.test("受付より先の Close を保存し、再起動後にも古い版や古い現況で着手しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    eq(q.github.observe(closed), true);
    eq(q.github.list(100, 0).length, 0);
    eq(q.github.observe(start), true);
    eq(q.github.observe(start), false);
    eq(q.github.observe({ ...start, delivery: "new" }), false);
    eq(q.github.get(1)?.updatedAt, next);
    eq(q.classify(1, "normal"), false);
    q.close();
    q = new Queue(path);
    const rev = q.github.get(1)!.revision;
    eq(q.github.confirm(1, rev, "normal", state), "stale");
    eq(
      q.github.confirm(1, rev, "normal", { ...state, updatedAt: next }),
      "stale",
    );
    eq(q.claim(), null);
    eq(q.outbox.pending().length, 0);
    eq(
      q.github.confirm(1, rev, "normal", {
        ...state,
        state: "closed",
        updatedAt: next,
      }),
      "closed",
    );
    eq(q.get(1)?.stage, "closed");
    eq(q.reopen(1, "regression", "new evidence"), false);
    eq(q.history().some((h) => h.event === "reopen-proposed"), true);
    eq(q.github.get(1), undefined);
    eq(q.outbox.pending().some((o) => o.target === "github"), false);
    eq(
      q.github.observe({
        ...start,
        action: "reopened",
        updatedAt: later,
        delivery: "again",
      }),
      true,
    );
    eq(q.claim(), null);
    eq(q.github.confirm(1, rev, "normal", state), "stale");
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", {
        ...state,
        updatedAt: later,
      }),
      "queued",
    );
    eq(q.outbox.pending().some((o) => o.target === "github"), false);
    eq(q.claim()?.issue, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("分類確定は同一トランザクションで受信版・最新の担当・緊急停止を照合", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), other = new Queue(path);
  try {
    q.github.observe(start);
    const v = q.github.get(1)!.revision;
    eq(q.github.confirm(1, v, "normal", { ...state, issue: 2 }), "stale");
    eq(other.github.observe(assigned), true);
    eq(q.github.confirm(1, v, "normal", state), "stale");
    const rev = q.github.get(1)!.revision;
    const assignedNow = { ...state, assigned: true, updatedAt: next };
    q.setMode("emergency");
    eq(q.github.confirm(1, rev, "normal", assignedNow), "stale");
    q.setMode("running");
    eq(q.github.confirm(1, rev, "normal", assignedNow), "assigned");
    eq(other.github.confirm(1, rev, "normal", assignedNow), "stale");
    eq(q.claim(), null);
    eq(q.get(1)?.hold, "assigned");
    eq(
      q.github.observe({
        ...start,
        action: "unassigned",
        updatedAt: later,
        delivery: "clear",
      }),
      true,
    );
    eq(q.assignmentReleased(1, q.revision(1), 4), false);
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", {
        ...state,
        updatedAt: later,
      }),
      "queued",
    );
    eq(q.claim()?.issue, 1);
  } finally {
    other.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("作業中の担当変更で QA 予約を無効化し、削除確認と再照合を別々に待つ", () => {
  const q = new Queue(),
    host = new MockGVisor(),
    worker = new Worker(q, host),
    m = new MockServices();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const job = worker.start()!;
    host.confirm = false;
    eq(worker.stop(job, "saved", { stage: "qa", sha: sample.sha }), false);
    eq(q.github.observe(assigned), true);
    const rev = q.github.get(1)!.revision;
    const actual = { ...state, updatedAt: next, assigned: true };
    eq(q.github.confirm(1, rev, "normal", actual), "stopping");
    eq(q.get(1)?.stage, "working");
    eq(worker.start(), null);
    q.outbox.drain(m);
    eq(m.effects().some((e) => String(e.ref).endsWith("/1")), false);
    host.confirm = true;
    eq(worker.recover(), true);
    eq(q.get(1)?.checkpoint, "saved");
    eq(q.get(1)?.stage, "blocked");
    eq(q.resume(1, "change", "generic"), false);
    eq(q.github.confirm(1, rev, "normal", actual), "assigned");
    eq(q.get(1)?.hold, "assigned");
    eq(worker.start()?.issue, 2);
    eq(q.outbox.pending().some((op) => op.target === "github"), false);
  } finally {
    q.close();
    m.close();
  }
});

Deno.test("機密への再分類で未送信予約は全て撤回、成否不明は照合のみ。管理画面にも出さない", () => {
  const q = new Queue(), m = new MockServices();
  try {
    q.receive(opened(1));
    m.loseReply = "discord";
    q.outbox.drain(m);
    const before = m.effects().length;
    q.rank(1, 1, "changed", "human");
    eq(
      q.github.observe({ ...start, action: "edited", delivery: "edit" }),
      true,
    );
    eq(q.claim(), null);
    eq(q.github.confirm(1, q.github.get(1)!.revision, "security"), "security");
    eq(q.get(1)?.hold, "security");
    const view = snapshot(q, { id: "viewer", grants: ["view"] });
    eq(view.jobs.length, 0);
    eq(view.history.length, 0);
    eq(view.pending, 0);
    eq(metrics(q).newIssues.open, 0);
    q.outbox.drain(m);
    eq(m.effects().length, before);
    eq(q.outbox.pending().length, 0);
    eq(q.github.observe(assigned), false);
    eq(q.github.get(1), undefined);
  } finally {
    m.close();
    q.close();
  }
});

Deno.test("最新の照合でも仕様判断の保留や人間の Close を勝手に解除しない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "saved", {
      stage: "blocked",
      hold: "spec",
      reason: "spec",
    });
    q.github.observe({ ...start, action: "edited" });
    eq(q.github.confirm(1, q.github.get(1)!.revision, "normal", state), "held");
    eq(q.get(1)?.hold, "spec");
    q.observeHumanState(1, "closed", 9);
    q.github.observe({
      ...start,
      action: "edited",
      delivery: "other",
      updatedAt: next,
    });
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", {
        ...state,
        updatedAt: next,
      }),
      "stale",
    );
    eq(q.get(1)?.stage, "closed");
    eq(q.claim(), null);
  } finally {
    q.close();
  }
});

Deno.test("再判定中は集計・知識・配信から除外。作業中の機密判定を無条件の再開より優先", () => {
  const q = new Queue(), host = new MockGVisor(), worker = new Worker(q, host);
  try {
    q.receive(opened(1));
    q.note(1, "tabs", "verified", "source", "reviewer", "internal");
    const job = worker.start()!;
    host.confirm = false;
    q.github.observe({ ...start, action: "edited" });
    eq(q.knowledge("tabs").length, 0);
    eq(q.note(1, "tabs", "verified", "source", "reviewer", "note"), false);
    eq(snapshot(q, { id: "test", grants: ["view"] }).jobs.length, 0);
    eq(q.outbox.deliverySummary().length, 0);
    const rev = q.github.get(1)!.revision;
    eq(q.github.confirm(1, rev, "security"), "security");
    eq(q.github.confirm(1, rev, "normal", state), "stale");
    eq(q.get(1)?.stage, "working");
    eq(worker.recover(), false);
    eq(q.claim(), null);
    host.confirm = true;
    eq(worker.recover(), true);
    eq(q.get(job.issue)?.hold, "security");
    eq(q.knowledge("tabs").length, 0);
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
  }
});

Deno.test("仕様保留中に担当者がついたとき、仕様決定だけで重複着手しない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "saved", {
      stage: "blocked",
      hold: "spec",
      reason: "manual",
    });
    q.github.observe(assigned);
    eq(
      q.github.confirm(1, 1, "normal", {
        ...state,
        assigned: true,
        updatedAt: next,
      }),
      "held",
    );
    eq(q.resume(1, "change", "decided"), false);
    eq(q.claim(), null);
    q.github.observe({
      ...start,
      action: "unassigned",
      delivery: "return",
      updatedAt: later,
    });
    eq(
      q.github.confirm(1, 2, "normal", { ...state, updatedAt: later }),
      "held",
    );
    eq(q.get(1)?.hold, "spec");
    eq(q.resume(1, "change", "decided"), true);
    eq(q.claim()?.issue, 1);
  } finally {
    q.close();
  }
});

Deno.test("旧版で分類待ちの受信は再接続時に引き継ぎ、現況照合前に解放しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.intake(1, "legacy-id", false);
    q.close();
    q = new Queue(path);
    eq(q.github.get(1)?.action, "legacy");
    eq(q.classify(1, "normal"), false);
    eq(q.github.confirm(1, 1, "normal", state), "queued");
    q.close();
    q = new Queue(path);
    eq(q.github.get(1), undefined);
    eq(q.claim()?.issue, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("Close の前からの独立した保留を、再開後の編集と再起動をまたいで復元する", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    q.release(q.claim()!, "saved", {
      stage: "blocked",
      hold: "spec",
      reason: "knowledge/1/conflict/2",
    });
    q.github.observe(closed);
    eq(
      q.github.confirm(1, 1, "normal", {
        ...state,
        state: "closed",
        updatedAt: next,
      }),
      "closed",
    );
    eq(q.get(1)?.stage, "closed");
    q.github.observe({
      ...start,
      delivery: "reopen",
      action: "reopened",
      updatedAt: "2026-12-10T12:00:08Z",
    });
    q.github.observe({
      ...start,
      delivery: "edit",
      action: "edited",
      updatedAt: later,
    });
    q.close();
    q = new Queue(path);
    eq(q.github.get(1)?.action, "edited");
    eq(
      q.github.confirm(1, 3, "normal", { ...state, updatedAt: later }),
      "held",
    );
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.hold, "spec");
    eq(q.get(1)?.reason, "knowledge/1/conflict/2");
    eq(q.claim(), null);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("回答・QA・レビュー待ちは通常の編集を確認しても、待機条件と元の予約を維持する", () => {
  for (const stage of ["reporter", "qa", "review"] as const) {
    const q = new Queue();
    try {
      q.receive(opened(1));
      const job = q.claim()!;
      if (stage === "reporter") {
        q.release(job, "saved", { stage, reason: "ask/ja/version" });
      } else {
        q.release(job, "saved", { stage: "qa", sha: sample.sha });
        q.expect(1, sample.sha, sample.run);
        if (stage === "review") eq(q.result(1, sample), "review");
      }
      const before = q.get(1)!, pending = q.outbox.pending().map((op) => op.id);
      q.github.observe({ ...start, action: "edited" });
      eq(q.finish(1, sample.sha), false);
      eq(q.result(1, sample), "ignored");
      eq(q.github.confirm(1, 1, "normal", state), "held");
      const current = q.get(1)!;
      eq(current.stage, stage);
      eq(current.expected, before.expected);
      eq(current.reason, before.reason);
      eq(
        q.outbox.pending().filter((op) => pending.includes(op.id)).length,
        pending.length,
      );
      eq(q.claim(), null);
      if (stage === "qa") eq(q.result(1, sample), "review");
    } finally {
      q.close();
    }
  }
});

Deno.test("最新の編集があっても再開の根拠が残る。古い再開の後着や編集だけでは解除しない", () => {
  const q = new Queue();
  try {
    q.github.observe(start);
    q.github.confirm(1, 1, "normal", state);
    q.github.observe(closed);
    eq(
      q.github.confirm(1, 2, "normal", {
        ...state,
        state: "closed",
        updatedAt: next,
      }),
      "closed",
    );
    q.github.observe({ ...start, action: "reopened", delivery: "old-reopen" });
    q.github.observe({
      ...start,
      action: "edited",
      delivery: "edit",
      updatedAt: later,
    });
    eq(
      q.github.confirm(1, 4, "normal", { ...state, updatedAt: later }),
      "stale",
    );
    eq(q.github.get(1)?.revision, 4);
    q.github.observe({
      ...start,
      action: "reopened",
      delivery: "reopen",
      updatedAt: "2026-12-10T12:00:06Z",
    });
    eq(
      q.github.confirm(1, 5, "normal", { ...state, updatedAt: later }),
      "queued",
    );
    eq(q.claim()?.issue, 1);
  } finally {
    q.close();
  }
});

Deno.test("過去の再開通知は一度だけ消費し、次の人間の Close を編集で解除しない", () => {
  const q = new Queue();
  try {
    q.github.observe(start);
    q.github.confirm(1, 1, "normal", state);
    q.github.observe(closed);
    q.github.confirm(1, 2, "normal", {
      ...state,
      state: "closed",
      updatedAt: next,
    });
    q.github.observe({
      ...start,
      action: "reopened",
      delivery: "r",
      updatedAt: later,
    });
    eq(
      q.github.confirm(1, 3, "normal", { ...state, updatedAt: later }),
      "queued",
    );
    eq(q.observeHumanState(1, "closed", 100), true);
    q.github.observe({
      ...start,
      action: "edited",
      delivery: "edit",
      updatedAt: "2026-12-10T12:02:00Z",
    });
    eq(
      q.github.confirm(1, 4, "normal", {
        ...state,
        updatedAt: "2026-12-10T12:02:00Z",
      }),
      "stale",
    );
    eq(q.get(1)?.stage, "closed");
  } finally {
    q.close();
  }
});
