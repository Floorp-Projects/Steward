import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import type { Operation } from "./outbox.ts";
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw Error("Expected " + expected + " got " + actual);
  }
}

function payload(revision = 1) {
  const sha = "e".repeat(40), run = "4/2";
  return JSON.stringify({
    job: { issue: 5, attempt: 2, stage: "review", sha, expected: run },
    detail: JSON.stringify({
      stage: "review",
      mode: "enforce",
      sha,
      run,
      evidence: {
        provenance: {
          pr: 88,
          context: "sha256:" + "e".repeat(64),
          verification: "proof",
          review: "review-" + revision,
        },
      },
    }),
  });
}

for (const state of ["confirmed", "unknown", "absent", "original"] as const) {
  Deno.test("同じ正式レビューを再認定しても既送信を再生しない " + state, () => {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    const writes: number[] = [];
    const pending = () =>
      q.outbox.pending().filter((o) =>
        o.event === "result" && o.target === "discord"
      );
    const enqueue = (revision = 1) =>
      q.outbox.reserve(
        5,
        "result",
        ["discord", "jira", "confluence"],
        payload(revision),
      );
    const post = (_: string, o: Operation) => {
      if (o.event === "result" && o.target === "discord") writes.push(o.id);
      return "confirmed-" + o.id;
    };
    try {
      q.receive(opened(5));
      enqueue();
      q.outbox.drain({
        lookup: () => ({ kind: "unknown" }),
        apply: (key, o) => {
          const r = post(key, o);
          if (
            state !== "original" && o.target === "discord" &&
            o.event === "result"
          ) throw Error("lost");
          return r;
        },
      });
      q.outbox.withdrawReview(5);
      q.close();
      q = new Queue(path);
      enqueue();
      eq(q.outbox.pending().filter((o) => o.target !== "discord").length, 2);
      if (state === "original") eq(pending().length, 0);
      q.outbox.drain({
        lookup: () =>
          state === "confirmed"
            ? { kind: "confirmed", receipt: "late" }
            : state === "absent"
            ? { kind: "absent" }
            : { kind: "unknown" },
        apply: post,
      });
      eq(writes.length, 1);
      if (state === "absent") {
        eq(pending().length, 1);
        q.outbox.drain({ lookup: () => ({ kind: "unknown" }), apply: post });
        eq(writes.length, 2);
      }
      eq(pending().length, state === "unknown" ? 2 : 0);
      if (state !== "unknown") {
        enqueue(2);
        eq(pending().length, 1);
        q.outbox.drain({ lookup: () => ({ kind: "unknown" }), apply: post });
        eq(writes.length, state === "absent" ? 3 : 2);
      }
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  });
}
