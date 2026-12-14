import { Queue } from "./queue.ts";
import { NotSent } from "./outbox.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected pending close state");
}
const initial = {
  issue: 1,
  state: "open",
  assigned: false,
  author: "User",
  updatedAt: "2026-12-10T10:01:00Z",
} as const;
const edited = { ...initial, updatedAt: "2026-12-10T10:02:00Z" };
function prepare(path = ":memory:") {
  const q = new Queue(path);
  check(q.github.observe({ ...initial, action: "opened", delivery: "first" }));
  check(q.github.confirm(1, 1, "normal", initial) === "queued");
  q.outbox.drain({
    apply: () => "fixture",
    lookup: () => ({ kind: "unknown" }),
  });
  check(
    q.resolve(1, q.revision(1), {
      kind: "duplicate",
      tracker: 55,
      identical: true,
    }, "ja"),
  );
  return q;
}
const closes = (q: Queue) =>
  q.outbox.pending().filter((op) =>
    op.event === "closed" &&
    (op.target === "github" || op.target === "discord")
  );

for (const outcome of ["pending", "rejected", "absent"]) {
  Deno.test(
    "外部 Close 前の編集・担当変更を再開扱いせず古い完了を取り消す " + outcome,
    () => {
      for (const assigned of [false, true]) {
        Deno.mkdirSync(".test", { recursive: true });
        const path = Deno.makeTempFileSync({ dir: ".test" });
        let q = prepare(path);
        try {
          const before = closes(q);
          check(before.length === 2);
          if (outcome !== "pending") {
            q.outbox.drain({
              apply: (_key, op) => {
                if (
                  op.target === "github" && outcome === "absent"
                ) throw Error("timeout");
                throw new NotSent();
              },
              lookup: () => ({ kind: "unknown" }),
            });
          }
          const next = { ...edited, assigned };
          check(
            q.github.observe({
              ...next,
              action: assigned ? "assigned" : "edited",
              delivery: "second",
            }),
          );
          q.close();
          q = new Queue(path);
          check(q.github.confirm(1, 2, "normal", initial) === "stale");
          if (outcome === "absent") {
            check(
              q.github.confirm(1, 2, "normal", next) === "stale" &&
                q.get(1)?.stage === "closed",
            );
            let lookups = 0, sends = 0;
            q.outbox.drain({
              apply: () => {
                sends++;
                return "unexpected";
              },
              lookup: () => {
                lookups++;
                return { kind: "absent" };
              },
            });
            check(lookups === 1 && sends === 0);
          }
          check(
            q.github.confirm(1, 2, "normal", next) ===
              (assigned ? "assigned" : "queued"),
          );
          check(!q.github.get(1) && closes(q).length === 0);
          check(q.get(1)?.hold === (assigned ? "assigned" : null));
          check(!!q.claimCandidate() === !assigned);
          const entry = q.history().at(-1)!;
          check(entry.event === (assigned ? "intake-reviewed" : "resumed"));
          check(
            JSON.parse(String(entry.detail)).cancelledClose ===
              before.find((o) => o.target === "github")?.id,
          );
          check(
            !q.outbox.pending().some((op) =>
              op.target === "github" || op.event === "human-reopened"
            ),
          );
          q.close();
          q = new Queue(path);
          check(closes(q).length === 0);
        } finally {
          q.close();
          Deno.removeSync(path);
        }
      }
    },
  );
}

Deno.test("受領済み・結果不明・人間が閉じた案件は編集だけで開かず、明示の再開を待つ", () => {
  for (const outcome of ["confirmed", "unknown", "human", "notice"]) {
    const q = prepare();
    try {
      if (outcome === "notice") {
        check(
          q.github.observe({
            ...initial,
            action: "closed",
            state: "closed",
            delivery: "human-event",
          }),
        );
      } else if (outcome === "human") {
        check(q.observeHumanState(1, "closed", 5));
      } else {q.outbox.drain({
          apply: () => {
            if (outcome === "unknown") throw Error("timeout");
            return "fixture";
          },
          lookup: () => ({ kind: "unknown" }),
        });}
      check(
        q.github.observe({ ...edited, action: "edited", delivery: "second" }),
      );
      const rev = q.github.get(1)!.revision;
      check(q.github.confirm(1, rev, "normal", edited) === "stale");
      check(q.get(1)?.stage === "closed" && !q.claimCandidate());
      check(
        q.github.observe({
          ...edited,
          action: "reopened",
          delivery: "explicit",
        }),
      );
      check(q.github.confirm(1, rev + 1, "normal", edited) === "queued");
      check(q.history().at(-1)?.event === "human-reopened");
    } finally {
      q.close();
    }
  }
});
