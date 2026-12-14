import { opened, sample } from "./demo.ts";
import { askReporter } from "./issue_events.ts";
import { MockServices } from "./outbox.ts";
import type { Resolution } from "./public_reply.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const duplicate = { kind: "duplicate", tracker: 42, identical: true } as const;
Deno.test("未解決・情報待ち・根拠不足の場合は Close せず、人間の担当と保留を尊重", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2), false, "private", "security");
    q.receive(opened(3), false, "owner", "assigned");
    const revision = q.revision(1);
    for (
      const input of [
        { ...duplicate, tracker: 1 },
        { ...duplicate, tracker: 0 },
        { ...duplicate, identical: false },
        { kind: "resolved", version: "12.0", verified: false },
        { kind: "resolved", version: "unverified", verified: true },
        { kind: "design", sourceIssue: 11, approved: false },
        { kind: "design", approved: true },
        { kind: "upstream", bug: 13, floorpAction: "required" },
        { kind: "upstream", bug: 0, floorpAction: "none" },
        { kind: "timeout" },
        { kind: "failed" },
        { kind: "cannot-reproduce" },
        { kind: "merged" },
      ]
    ) eq(q.resolve(1, revision, input as Resolution, "ja"), false);
    for (const issue of [2, 3]) {
      eq(q.resolve(issue, q.revision(issue), duplicate, "en"), false);
    }
    eq(q.get(1)?.stage, "queued");
    const job = q.claim()!;
    eq(q.resolve(1, q.revision(1), duplicate, "en"), false);
    q.release(job, "checkpoint", {
      stage: "blocked",
      hold: "spec",
      reason: "decision",
    });
    eq(q.resolve(1, q.revision(1), duplicate, "en"), false);
    eq(q.outbox.pending().some((o) => o.target === "github"), false);
  } finally {
    q.close();
  }
});

Deno.test("公開できる確認根拠だけを日英の完了案内に含め、再開後に古い Close を繰り返さない", () => {
  const examples: [Resolution, string][] = [
    [duplicate, "#42"],
    [{ kind: "resolved", verified: true, version: "12.21.5" }, "12.21.5"],
    [{ kind: "design", sourceIssue: 77, approved: true }, "#77"],
    [
      { kind: "upstream", bug: 33, floorpAction: "none" },
      "bugzilla.mozilla.org/show_bug.cgi?id=33",
    ],
  ];
  for (const [evidence, reference] of examples) {
    for (const locale of ["en", "ja"] as const) {
      const q = new Queue(),
        m = new MockServices(),
        w = new Worker(q, new MockGVisor());
      try {
        q.receive(opened(1));
        askReporter(w, w.start()!, "internal", "en", "steps");
        const rev = q.revision(1);
        const input = { ...evidence, notes: "private" };
        eq(q.resolve(1, rev, input, locale), true);
        eq(q.get(1)?.stage, "closed");
        eq(q.resolve(1, rev, input, locale), false);
        eq(JSON.stringify(q.history()).includes("private"), false);
        m.loseReply = "github";
        q.outbox.drain(m);
        q.outbox.drain(m);
        const posts = m.effects().filter((o) => o.ref === "github/1");
        eq(posts.length, 1);
        const body = String(posts[0].body);
        eq(JSON.parse(body).action, "close");
        eq(body.includes("Steward (Bot)"), true);
        eq(body.includes(reference), true);
        for (const s of ["private", "jira/", "internal", "confluence/"]) {
          eq(body.includes(s), false);
        }
        eq(q.reopen(1, "new-info", "changed"), true);
        eq(q.resolve(1, rev, input, locale), false);
        eq(q.get(1)?.stage, "queued");
      } finally {
        q.close();
        m.close();
      }
    }
  }
});

Deno.test("確認済みマージはリリース未確認と区別し、QA が不十分なときに近道で閉じない", () => {
  const q = new Queue(), m = new MockServices();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    const p = sample;
    q.release(job, "checkpoint", { stage: "qa", sha: p.sha });
    eq(q.resolve(1, q.revision(1), duplicate, "ja"), false);
    q.expect(1, p.sha, p.run);
    eq(q.result(1, p), "review");
    eq(q.resolve(1, q.revision(1), duplicate, "ja"), false);
    eq(q.finish(1, p.sha, "ja"), true);
    q.outbox.drain(m);
    const close = m.effects().find((e) =>
      e.ref === "github/1" && e.event === "closed"
    )!;
    eq(String(close.body).includes("リリースは未確認"), true);
    eq(String(close.body).includes("jira/"), false);
  } finally {
    q.close();
    m.close();
  }
});
