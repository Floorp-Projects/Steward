import { deliverConfigured } from "./delivery.ts";
import { opened } from "./demo.ts";
import { type AsyncAdapter, NotSent } from "./outbox.ts";
import { Queue } from "./queue.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + " got " + a);
}
Deno.test("未設定の経路は試行せず、同じ送信先の未処理の先頭を飛ばさない", async () => {
  const q = new Queue(), signal = new AbortController().signal;
  try {
    q.receive(opened(1));
    q.note(1, "tab", "verified", "sample", "operator", "text");
    const calls: string[] = [];
    const adapter: AsyncAdapter = {
      lookup() {
        throw Error("unexpected lookup");
      },
      apply(key, op) {
        calls.push(op.event);
        return key;
      },
    };
    await deliverConfigured(q, () => ({ knowledge: adapter }), signal);
    eq(calls.length, 0);
    eq(q.outbox.pending().every((o) => o.tries === 0), true);
    await deliverConfigured(q, () => ({ tracking: adapter }), signal);
    eq(calls.join(), "opened,opened");
    await deliverConfigured(q, () => ({ knowledge: adapter }), signal);
    eq(calls.join(), "opened,opened,knowledge");
    const left = q.outbox.pending();
    eq(left.length, 1);
    eq(left[0].target, "discord");
    eq(left[0].tries, 0);
  } finally {
    q.close();
  }
});

for (const change of ["interrupted", "withdrawn", "pending", "cancelled"]) {
  Deno.test(
    "外部の事前読取中の状態変化は投稿直前にも確認 " + change,
    async () => {
      const q = new Queue(), stop = new AbortController();
      try {
        q.receive(opened(1));
        q.release(q.claim()!, "ref", { stage: "qa", sha: "a".repeat(40) });
        const observed: boolean[] = [];
        await deliverConfigured(q, (check) => ({
          proposal: {
            lookup: () => ({ kind: "unknown" }),
            async apply(_key, op) {
              observed.push(check(op), check({ ...op, payload: "different" }));
              await Promise.resolve();
              if (change === "interrupted") {
                q.requestMode("emergency");
                q.requestMode("running");
              }
              if (change === "withdrawn") q.outbox.withdrawWork(1);
              if (change === "pending") {
                q.github.observe({
                  issue: 1,
                  state: "open",
                  assigned: false,
                  action: "edited",
                  delivery: "notice",
                  updatedAt: "2026-12-01T12:00:00Z",
                });
              }
              if (change === "cancelled") stop.abort();
              observed.push(check(op));
              throw new NotSent();
            },
          },
        }), stop.signal);
        eq(observed.join(), "true,false,false");
        eq(q.outbox.pending().some((o) => o.uncertain), false);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("配信中に別接続で緊急停止と再開が続いても、以前の巡回から送信を続けない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new Queue(path);
  try {
    for (let i = 1; i <= 155; i++) {
      q.outbox.reserve(i, "opened", ["jira"], "{}");
    }
    const sent = new Set<number>();
    const deliver = () =>
      deliverConfigured(
        q,
        () => ({
          tracking: {
            lookup: () => ({ kind: "unknown" }),
            apply(key, op) {
              if (sent.size === 0) {
                setTimeout(() => {
                  peer.requestMode("emergency");
                  peer.requestMode("running");
                  peer.outbox.reserve(156, "opened", ["jira"], "{}");
                }, 0);
              }
              sent.add(op.issue);
              return key;
            },
          },
        }),
        new AbortController().signal,
        undefined,
        "jira",
      );
    await deliver();
    eq(sent.size > 0 && sent.size < 155, true);
    const left = q.outbox.pending("jira");
    eq(left.length, 156 - sent.size);
    eq(left.every((op) => op.tries === 0), true);
    await deliver();
    eq(sent.size, 156);
    eq(q.outbox.pending("jira").length, 0);
  } finally {
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});
