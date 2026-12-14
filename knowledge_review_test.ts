import { discord } from "./controls.ts";
import { opened } from "./demo.ts";
import { decideConflict, holdForConflict, knowledgeFor } from "./knowledge.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

function setup(q: Queue) {
  q.receive(opened(2));
  q.receive(opened(1));
  q.receive(opened(3), false, "private", "security");
  for (
    const status of ["approved", "hypothesis", "verified", "obsolete"] as const
  ) {
    q.note(1, "tabs", status, "page/" + status, "editor", "summary/" + status);
  }
  q.note(
    2,
    "tabs",
    "conflict",
    "page/new",
    "investigator",
    "synthetic contradiction",
  );
  q.note(1, "tabs", "conflict", "page/other", "editor", "separate case");
  q.note(1, "sidebar", "approved", "page/sidebar", "editor", "unrelated");
  const k = knowledgeFor(q, "tabs");
  return {
    feature: "tabs",
    approved: k.approved[0].id,
    conflict: k.conflict[0].id,
  };
}

Deno.test("機能と知識区分を分け、出典を保持し、別案件の矛盾・未承認記録を根拠に停止しない", () => {
  const q = new Queue(), w = new Worker(q, new MockGVisor());
  try {
    const pair = setup(q), k = knowledgeFor(q, "tabs");
    eq(q.note(3, "tabs", "approved", "page/3", "editor", "hidden"), false);
    eq(knowledgeFor(q, "tabs").approved.length, 1);
    eq(k.approved[0].source, "page/approved");
    eq(k.approved[0].actor, "editor");
    eq(k.conflict[0].issue, 2);
    eq(k.conflict.length, 2);
    eq(k.verified[0].summary, "summary/verified");
    const job = w.start()!;
    for (
      const approved of [
        k.verified[0],
        k.hypothesis[0],
        k.obsolete[0],
        knowledgeFor(q, "sidebar").approved[0],
      ]
    ) {
      eq(
        holdForConflict(q, w, job, { ...pair, approved: approved.id }, "saved"),
        "ignored",
      );
    }
    eq(
      holdForConflict(
        q,
        w,
        job,
        { ...pair, conflict: k.conflict[1].id },
        "saved",
      ),
      "ignored",
    );
    eq(q.get(2)?.stage, "working");
    eq(q.stopPlan(job), null);
  } finally {
    q.close();
  }
});

Deno.test("承認済み仕様との矛盾を保留し、再起動後も同じ判断の再送・権限不足・世代違いを拒否", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const host = new MockGVisor();
  let q = new Queue(path), w = new Worker(q, host);
  const directory = new Map([["staff", ["decision"] as const]]);
  const roles = new Map([["owner", ["decision"] as const]]);
  const denied = discord("staff", [], directory, roles)!;
  const admin = discord("staff", ["owner"], directory, roles)!;
  try {
    const pair = setup(q), job = w.start()!;
    host.confirm = false;
    eq(holdForConflict(q, w, job, pair, "saved"), "stopping");
    eq(holdForConflict(q, w, job, pair, "saved"), "ignored");
    eq(q.get(2)?.stage, "working");
    eq(decideConflict(q, w, admin, job, pair, 10), false);
    q.close();
    q = new Queue(path);
    w = new Worker(q, host);
    host.confirm = true;
    eq(w.recover(), true);
    eq(q.get(2)?.hold, "spec");
    eq(q.get(2)?.checkpoint, "saved");
    const pending = q.outbox.pending().filter((x) => x.event === "blocked");
    eq(pending.some((x) => x.target === "discord"), true);
    eq(JSON.stringify(pending).includes("synthetic contradiction"), false);
    eq(
      decideConflict(q, w, admin, job, { ...pair, feature: "sidebar" }, 10),
      false,
    );
    eq(decideConflict(q, w, denied, job, pair, 10), false);
    eq(q.audits().at(-1)?.allowed, 0);
    eq(decideConflict(q, w, admin, job, pair, 10), true);
    eq(q.audits().at(-1)?.actor, "discord/staff");
    const next = w.start()!;
    eq(next.issue, 2);
    eq(holdForConflict(q, w, job, pair, "old"), "ignored");
    eq(holdForConflict(q, w, next, pair, "saved2"), "held");
    eq(decideConflict(q, w, admin, job, pair, 11), false);
    eq(
      q.resume(2, "old", "old decision", "blocked", {
        attempt: job.attempt,
        hold: "spec",
        reason: q.get(2)!.reason,
      }),
      false,
    );
    eq(q.resume(2, "unrelated", "no reference"), false);
    eq(decideConflict(q, w, admin, next, pair, 10), false);
    eq(q.get(2)?.hold, "spec");
    eq(decideConflict(q, w, admin, next, pair, 11), true);
    eq(knowledgeFor(q, "tabs").approved.length, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
