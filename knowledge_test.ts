import { opened } from "./demo.ts";
import { MockServices } from "./outbox.ts";
import { Queue } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("知識区分・必須情報を実行時に確認し、不正な入力と機密案件は記録も配信もしない", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2), false, "private", "security");
    const history = q.history().length, pending = q.outbox.pending().length;
    for (const input of ["", "APPROVED", "unknown", null, 1]) {
      // Exercise the runtime boundary even if callers bypass the TS union.
      eq(
        q.note(1, "tabs", input as "approved", "page/1", "owner", "reason"),
        false,
      );
    }
    eq(q.note(1, "tabs", "verified", " ", "owner", "reason"), false);
    eq(q.note(1, "tabs", "approved", "page/1", "", "reason"), false);
    eq(q.note(2, "tabs", "approved", "page/2", "owner", "reason"), false);
    eq(q.note(3, "tabs", "verified", "page/3", "owner", "reason"), false);
    eq(q.knowledge("tabs").length, 0);
    eq(q.history().length, history);
    eq(q.outbox.pending().length, pending);
  } finally {
    q.close();
  }
});

Deno.test("知識登録と履歴は Confluence の予約失敗時に一緒にロールバック", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const history = q.history().length;
    q.outbox.reserve = () => {
      throw Error("reservation failed");
    };
    let failure;
    try {
      q.note(1, "tabs", "verified", "page/1", "reviewer", "reason");
    } catch (error) {
      failure = (error as Error).message;
    }
    eq(failure, "reservation failed");
    eq(q.knowledge("tabs").length, 0);
    eq(q.history().length, history);
  } finally {
    q.close();
  }
});

Deno.test("知識の各判断を履歴から追え、応答消失・再送・進捗変更でも個別調査と共存する", () => {
  const q = new Queue(), remote = new MockServices();
  try {
    q.receive(opened(1));
    q.outbox.drain(remote);
    const states = [
      "hypothesis",
      "verified",
      "approved",
      "conflict",
      "obsolete",
    ] as const;
    for (const [i, status] of states.entries()) {
      eq(
        q.note(1, "tabs", status, "page/" + i, "actor-" + i, "reason-" + i),
        true,
      );
    }
    const entries = q.knowledge("tabs");
    const events = q.history().filter((h) => h.event === "knowledge");
    const operations = q.outbox.pending();
    eq(entries.length, states.length);
    eq(events.length, states.length);
    eq(operations.length, states.length);
    remote.loseReply = "confluence";
    q.outbox.drain(remote);
    eq(remote.receipts().filter((r) => r.event === "knowledge").length, 1);
    eq(q.outbox.pending().length, states.length);
    eq(q.rank(1, 1, "manual", "human"), true);
    q.outbox.drain(remote);
    q.outbox.drain(remote);
    eq(q.outbox.pending().length, 0);
    eq(
      remote.receipts().filter((r) => r.event === "knowledge").length,
      states.length,
    );
    const objects = remote.objects();
    const record = objects.find((o) => o.ref === "confluence/1");
    eq(JSON.parse(String(record?.snapshot)).job.manual, 1);
    for (const [i, status] of states.entries()) {
      const detail = JSON.parse(String(events[i].detail));
      eq(events[i].issue, 1);
      eq(detail.knowledgeId, entries[i].id);
      eq(detail.status, status);
      eq(entries[i].status, status);
      eq(entries[i].source, "page/" + i);
      eq(entries[i].actor, "actor-" + i);
      eq(entries[i].summary, "reason-" + i);
      eq(operations[i].target, "confluence");
      const ref = "confluence/knowledge/1/" + operations[i].id;
      const page = JSON.parse(
        String(objects.find((o) => o.ref === ref)?.snapshot),
      );
      eq(page.knowledgeId, entries[i].id);
      eq(page.status, status);
      eq(page.source, entries[i].source);
    }
  } finally {
    remote.close();
    q.close();
  }
});
