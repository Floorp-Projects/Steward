import { opened } from "./demo.ts";
import { metrics } from "./metrics.ts";
import { MockServices, NotSent } from "./outbox.ts";
import { Queue } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const state = {
  issue: 1,
  state: "open",
  assigned: false,
  updatedAt: "2026-12-10T12:01:00Z",
  author: "User",
} as const;
const edit = { ...state, action: "edited", delivery: "edit" } as const;
const earlier = "2026-12-10T12:00:00Z";

for (const delivery of ["pending", "rejected", "unknown", "confirmed"]) {
  Deno.test(`人間の再開後、旧 Close は照合だけ行い再起動後も送信しない (${delivery})`, () => {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const services = new MockServices();
    let q = new Queue(path);
    try {
      q.receive(opened(1));
      q.outbox.drain(services);
      eq(
        q.resolve(1, q.revision(1), {
          kind: "resolved",
          version: "1.2",
          verified: true,
        }, "ja"),
        true,
      );
      const close = q.outbox.pending().find((op) => op.target === "github")!;
      eq(close.event, "closed");
      if (delivery === "rejected") {
        q.outbox.drain({
          lookup: () => ({ kind: "unknown" }),
          apply: () => {
            throw new NotSent();
          },
        });
      } else if (delivery !== "pending") {
        if (delivery === "unknown") services.loseReceipt = "github";
        else services.loseReply = "github";
        q.outbox.drain(services);
      }
      // A delayed close webhook may never arrive. A later edit must not erase the reopen.
      eq(
        q.github.observe({
          ...edit,
          action: "reopened",
          updatedAt: earlier,
          delivery: "reopened",
        }),
        true,
      );
      eq(q.github.observe(edit), true);
      eq(q.github.confirm(1, 2, "normal", state), "queued");
      q.close();
      q = new Queue(path);
      let lookups = 0, sends = 0;
      const drain = () =>
        q.outbox.drain({
          lookup(key, op) {
            if (op.id === close.id) lookups++;
            return services.lookup(key, op);
          },
          apply(key, op) {
            if (
              op.event === "closed" && ["github", "discord"].includes(op.target)
            ) sends++;
            return services.apply(key, op);
          },
        });
      drain();
      eq(sends, 0);
      eq(lookups, delivery === "unknown" || delivery === "confirmed" ? 1 : 0);
      eq(
        q.outbox.pending().some((op) => op.id === close.id),
        delivery === "unknown",
      );
      if (delivery === "unknown") {
        const effect = services.effects().find((row) =>
          row.ref === "github/1"
        )!;
        eq(services.confirm(close, Number(effect.id)), true);
      }
      drain();
      eq(sends, 0);
      eq(q.outbox.pending().length, 0);
      eq(q.claim()?.issue, 1);
    } finally {
      q.close();
      services.close();
      Deno.removeSync(path);
    }
  });
}

Deno.test("既存案件より先に編集を受信しても、最新の現況を確認後に既存順位で処理する", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    eq(q.github.observe(edit), true);
    eq(q.github.list().length, 0);
    eq(q.receive(opened(1)), false);
    eq(q.receive(opened(1), true, "import"), true);
    eq(q.receive(opened(1), true, "import"), false);
    eq(q.receive(opened(1), true, "other"), false);
    eq(
      q.github.observe({
        ...edit,
        action: "opened",
        updatedAt: earlier,
        delivery: "opened",
      }),
      false,
    );
    q.close();
    q = new Queue(path);
    eq(q.github.list().length, 1);
    const pending = q.github.get(1)!;
    eq(pending.action, "edited");
    eq(pending.updatedAt, state.updatedAt);
    eq(q.classify(1, "normal"), false);
    eq(
      q.github.confirm(1, pending.revision, "normal", {
        ...state,
        updatedAt: earlier,
      }),
      "stale",
    );
    eq(q.claim(), null);
    eq(q.outbox.pending().length, 0);
    eq(q.github.confirm(1, pending.revision, "normal", state), "queued");
    eq(q.get(1)?.backlog, 1);
    eq(q.history().filter((h) => h.event === "backlog").length, 1);
    eq(metrics(q).backlog.open, 1);
    eq(metrics(q).backlog.unknownAge, 0);
    q.receive(opened(2));
    eq(q.claim()?.issue, 2);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("既存案件の取込で先行する Close・担当変更・機密分類を無視しない", () => {
  const q = new Queue();
  try {
    eq(q.github.observe({ ...edit, action: "closed", state: "closed" }), true);
    eq(q.receive(opened(1), true), true);
    const rev = q.github.get(1)!.revision;
    eq(q.github.confirm(1, rev, "normal", state), "stale");
    eq(
      q.github.confirm(1, rev, "normal", { ...state, state: "closed" }),
      "closed",
    );
    eq(q.get(1)?.backlog, 1);
    eq(
      q.github.observe({
        ...edit,
        issue: 2,
        action: "assigned",
        assigned: true,
        delivery: "assignee",
      }),
      true,
    );
    eq(q.receive(opened(2), true), true);
    const assigned = q.github.get(2)!.revision;
    eq(
      q.github.confirm(2, assigned, "normal", {
        ...state,
        issue: 2,
        assigned: true,
      }),
      "assigned",
    );
    eq(q.get(2)?.hold, "assigned");
    eq(q.get(2)?.backlog, 1);
    eq(q.github.observe({ ...edit, issue: 3, delivery: "third" }), true);
    eq(q.receive(opened(3), true, "import", "security"), true);
    eq(q.get(3)?.hold, "security");
    eq(q.github.get(3), undefined);
    eq(q.outbox.pending().some((op) => op.issue === 3), false);
    eq(q.claim(), null);
  } finally {
    q.close();
  }
});
