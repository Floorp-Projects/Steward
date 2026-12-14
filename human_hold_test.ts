import { opened } from "./demo.ts";
import { observeHumanState } from "./issue_events.ts";
import { decideConflict, holdForConflict, knowledgeFor } from "./knowledge.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

function setup(q: Queue, host: MockGVisor, delay: boolean) {
  const w = new Worker(q, host);
  q.receive(opened(1));
  q.note(1, "tabs", "approved", "doc/1", "editor", "approved");
  q.note(1, "tabs", "conflict", "doc/2", "investigator", "conflict");
  const records = knowledgeFor(q, "tabs");
  const pair = {
    feature: "tabs",
    approved: records.approved[0].id,
    conflict: records.conflict[0].id,
  };
  const job = w.start()!;
  host.confirm = !delay;
  eq(holdForConflict(q, w, job, pair, "saved"), delay ? "stopping" : "held");
  return { w, job, pair };
}

const close = {
  repo: REPO,
  issue: 1,
  actor: "human",
  state: "closed",
  revision: 1,
} as const;
const reopen = { ...close, state: "open", revision: 2 } as const;
const snapshot = {
  issue: 1,
  state: "open",
  assigned: false,
  updatedAt: "2026-12-10T12:02:00Z",
  author: "User",
} as const;

for (const route of ["timeline", "webhook", "mixed", "early"]) {
  for (const delay of [false, true]) {
    if (route === "early" && !delay) continue;
    Deno.test(`仕様判断待ちを人間の Close・再開後も維持 ${route} 削除待ち=${delay}`, () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const host = new MockGVisor();
      let q = new Queue(path);
      try {
        const { w, job, pair } = setup(q, host, delay);
        const closed = {
          ...snapshot,
          updatedAt: "2026-12-10T12:01:00Z",
          state: "closed",
        } as const;
        if (route === "webhook") {
          eq(
            q.github.observe({
              ...closed,
              action: "closed",
              delivery: "close",
            }),
            true,
          );
          eq(observeHumanState(q, w, reopen), false);
          if (delay) eq(q.github.confirm(1, 1, "normal", closed), "stopping");
        } else {
          eq(observeHumanState(q, w, close), true);
          eq(observeHumanState(q, w, close), false);
          if (route === "early") eq(observeHumanState(q, w, reopen), true);
        }
        if (delay) {
          eq(q.get(1)?.stage, "working");
          eq(q.claim(), null);
        }
        q.close();
        q = new Queue(path);
        const next = new Worker(q, host);
        host.confirm = true;
        if (delay) eq(next.recover(), true);
        if (route === "webhook") {
          eq(q.github.confirm(1, 1, "normal", closed), "closed");
          eq(observeHumanState(q, next, reopen), false);
        }
        if (route !== "early") {
          eq(q.get(1)?.stage, "closed");
          eq(q.get(1)?.hold, "human-closed");
          eq(q.reopen(1, "auto", "recurrence"), false);
        }
        if (route === "webhook" || route === "mixed") {
          eq(
            q.github.observe({
              ...snapshot,
              action: "reopened",
              delivery: "open",
            }),
            true,
          );
          eq(
            q.github.confirm(1, q.github.get(1)!.revision, "normal", snapshot),
            "held",
          );
        } else if (route === "timeline") {
          eq(observeHumanState(q, next, reopen), true);
        }
        eq(q.get(1)?.stage, "blocked");
        eq(q.get(1)?.hold, "spec");
        eq(q.get(1)?.checkpoint, "saved");
        eq(q.get(1)?.attempt, job.attempt);
        eq(q.resume(1, "generic", "manual"), false);
        eq(q.claim(), null);
        const admin = { id: "staff", grants: ["decision"] as const };
        eq(decideConflict(q, next, admin, job, pair, 10), true);
        eq(q.get(1)?.stage, "queued");
        // A consumed wait must not reappear after another close/reopen.
        eq(observeHumanState(q, next, { ...close, revision: 3 }), true);
        eq(observeHumanState(q, next, { ...reopen, revision: 4 }), true);
        eq(q.get(1)?.stage, "queued");
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    });
  }
}

for (const decision of ["security", "assigned"]) {
  Deno.test(`再開時に確認した ${decision} を保存済みの仕様判断待ちより優先`, () => {
    const q = new Queue();
    try {
      const { w } = setup(q, new MockGVisor(), false);
      eq(observeHumanState(q, w, close), true);
      const assigned = { ...snapshot, assigned: true };
      eq(
        q.github.observe({ ...assigned, action: "reopened", delivery: "open" }),
        true,
      );
      eq(
        decision === "security"
          ? q.github.confirm(1, 1, "security")
          : q.github.confirm(1, 1, "normal", assigned),
        decision,
      );
      eq(q.get(1)?.hold, decision);
      eq(observeHumanState(q, w, reopen), false);
      eq(q.claim(), null);
      const unassigned = { ...snapshot, updatedAt: "2026-12-10T12:03:00Z" };
      eq(
        q.github.observe({
          ...unassigned,
          action: "unassigned",
          delivery: "free",
        }),
        decision === "assigned",
      );
      if (decision === "assigned") {
        eq(q.github.confirm(1, 2, "normal", unassigned), "held");
        eq(q.get(1)?.hold, "spec");
        eq(q.claim(), null);
      } else eq(q.get(1)?.hold, "security");
    } finally {
      q.close();
    }
  });
}
