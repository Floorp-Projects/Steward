import { opened, sample } from "./demo.ts";
import {
  answerReporter,
  askReporter,
  observeHumanState,
  observeReview,
  releaseAssignment,
} from "./issue_events.ts";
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

Deno.test("質問の受領・報告者本人・現試行の回答を照合。別人や再送は再開しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const m = new MockServices(), host = new MockGVisor();
  let q = new Queue(path), w = new Worker(q, host);
  try {
    q.receive(opened(1));
    const job = w.start()!;
    eq(askReporter(w, job, "working-copy", "ja", "steps"), true);
    const question = q.outbox.pending().find((op) => op.target === "github")!;
    const event = {
      repo: REPO,
      issue: 1,
      actor: "human" as const,
      reporterId: 4,
      authorId: 4,
      commentId: 10,
      question: question.id,
      classification: "normal" as const,
    };
    eq(q.answer(1, "legacy"), false);
    eq(q.resume(1, "legacy", "unverified", "reporter"), false);
    eq(answerReporter(q, event), false);
    m.loseReply = "github";
    q.outbox.drain(m);
    eq(answerReporter(q, event), false);
    q.outbox.drain(m);
    const body = String(m.effects().find((e) => e.ref === "github/1")!.body);
    eq(body.includes("再現手順"), true);
    eq(body.includes("working-copy"), false);
    eq(body.includes("jira/"), false);
    q.close();
    q = new Queue(path);
    w = new Worker(q, host);
    for (
      const patch of [
        { authorId: 5 },
        { actor: "bot" as const },
        { classification: "security" as const },
        { repo: "unrelated" },
        { issue: 2 },
        { commentId: 0 },
        { question: question.id + 1 },
      ]
    ) eq(answerReporter(q, { ...event, ...patch }), false);
    eq(answerReporter(q, event), true);
    eq(answerReporter(q, event), false);
    eq(askReporter(w, w.start()!, "another-ref", "en", "version"), true);
    const latest = q.outbox.pending().find((op) => op.target === "github")!;
    q.outbox.drain(m);
    const response = String(
      m.effects().filter((e) => e.ref === "github/1").at(-1)!.body,
    );
    eq(response.includes("version"), true);
    eq(response.includes("Steward"), true);
    eq(answerReporter(q, { ...event, commentId: 11 }), false);
    eq(answerReporter(q, { ...event, question: latest.id }), false);
    eq(
      answerReporter(q, { ...event, question: latest.id, commentId: 11 }),
      true,
    );
    eq(q.get(1)?.stage, "queued");
    eq(q.history().filter((x) => x.event === "resumed").length, 2);
    eq(JSON.stringify(q.history()).includes("reporterId"), false);
  } finally {
    q.close();
    m.close();
    Deno.removeSync(path);
  }
});

Deno.test("未対応の文面で公開予約や自動 Close を作らない", () => {
  const q = new Queue(), w = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const job = w.start()!;
    eq(askReporter(w, job, "ref", "ja", "free text" as "steps"), false);
    eq(askReporter(w, job, "ref", "unknown" as "ja", "steps"), false);
    eq(q.get(1)?.stage, "working");
    eq(q.outbox.pending().some((op) => op.target === "github"), false);
  } finally {
    q.close();
  }
});

Deno.test("レビューの要修正と競合は現在の試行と SHA で一度だけ再調査。重複や旧承認を無視", () => {
  for (const reason of ["changes-requested", "conflict"] as const) {
    const q = new Queue(), m = new MockServices();
    try {
      q.receive(opened(1));
      q.release(q.claim()!, "branch", { stage: "qa", sha: sample.sha });
      q.expect(1, sample.sha, sample.run);
      eq(q.result(1, sample), "review");
      const signal = {
        repo: REPO,
        issue: 1,
        sha: sample.sha,
        attempt: 1,
        eventId: 21,
        reason,
      };
      for (
        const patch of [
          { repo: "elsewhere" },
          { issue: 2 },
          { sha: "b".repeat(40) },
          { attempt: 2 },
          { reason: "approved" as typeof reason },
          { eventId: 0 },
        ]
      ) {
        eq(observeReview(q, { ...signal, ...patch }), false);
      }
      eq(q.get(1)?.stage, "review");
      eq(observeReview(q, signal), true);
      eq(observeReview(q, signal), false);
      eq(q.get(1)?.stage, "queued");
      eq(q.get(1)?.failures, 0);
      eq(q.get(1)?.checkpoint, "branch");
      eq(q.finish(1, sample.sha), false);
      eq(q.result(1, sample), "ignored");
      q.outbox.drain(m);
      eq(
        m.effects().some((o) => o.ref === "discord/1" && o.event === "result"),
        false,
      );
      eq(
        m.effects().some((o) =>
          o.ref === "confluence/1" && o.event === "result"
        ),
        true,
      );
      eq(m.effects().some((o) => o.ref === "github/1"), false);
      q.release(q.claim()!, "branch2", { stage: "qa", sha: sample.sha });
      eq(observeReview(q, signal), false);
      eq(observeReview(q, { ...signal, attempt: 2 }), false);
      eq(q.get(1)?.stage, "qa");
    } finally {
      q.close();
      m.close();
    }
  }
});

Deno.test("レビュー依頼の未送信は取り下げ、成否不明のものは照合だけ行う", () => {
  for (const lost of [true, false]) {
    const q = new Queue(), m = new MockServices();
    try {
      q.receive(opened(1));
      q.release(q.claim()!, "branch", { stage: "qa", sha: sample.sha });
      q.expect(1, sample.sha, sample.run);
      q.outbox.drain(m);
      eq(q.result(1, sample), "review");
      if (lost) {
        m.loseReply = "discord";
        q.outbox.drain(m);
      }
      eq(q.changeHead(1, sample.sha, "b".repeat(40)), true);
      eq(
        q.outbox.pending().some((o) =>
          o.target === "discord" && o.event === "result"
        ),
        lost,
      );
      q.outbox.drain(m);
      q.outbox.drain(m);
      eq(
        m.effects().filter((o) => o.ref === "discord/1" && o.event === "result")
          .length,
        lost ? 1 : 0,
      );
      eq(q.outbox.pending().length, 0);
    } finally {
      q.close();
      m.close();
    }
  }
});

Deno.test("担当者のいる案件は通常の再開指示で着手せず、担当解除と未解決の確認が必要", () => {
  const q = new Queue();
  try {
    q.receive(opened(1), false, "assigned", "assigned");
    q.receive(opened(2), false, "private", "security");
    const event = {
      repo: REPO,
      issue: 1,
      revision: q.revision(1),
      state: "open" as const,
      assigned: false,
      classification: "normal" as const,
      changeId: 41,
    };
    eq(q.resume(1, "generic", "ok"), false);
    eq(q.resume(1, "generic", "ok", "blocked", q.get(1)!), false);
    for (
      const patch of [
        { assigned: true },
        { state: "closed" as const },
        { classification: "security" as const },
        { repo: "other" },
        { changeId: 0 },
        { issue: 2, revision: q.revision(2) },
      ]
    ) eq(releaseAssignment(q, { ...event, ...patch }), false);
    eq(q.claim(), null);
    q.rank(1, 1, "important", "human");
    eq(releaseAssignment(q, event), false);
    const current = { ...event, revision: q.revision(1) };
    q.setMode("emergency");
    eq(releaseAssignment(q, current), false);
    q.setMode("running");
    eq(releaseAssignment(q, current), true);
    eq(releaseAssignment(q, current), false);
    eq(q.claim()?.issue, 1);
    eq(q.history().filter((h) => h.event === "resumed").length, 1);
  } finally {
    q.close();
  }
});
