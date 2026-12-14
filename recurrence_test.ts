import { opened } from "./demo.ts";
import { MockServices, NotSent } from "./outbox.ts";
import { Queue } from "./queue.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + ", got " + a);
}
for (
  const situation of ["new", "not sent", "absent", "uncertain", "received"]
) {
  Deno.test(
    "再発時の旧Closeは撤回、実際に閉じた案件だけを再開 " + situation,
    () => {
      const q = new Queue(), service = new MockServices();
      try {
        q.receive(opened(1));
        q.outbox.drain(service);
        eq(
          q.resolve(1, q.revision(1), {
            kind: "duplicate",
            identical: true,
            tracker: 77,
          }, "ja"),
          true,
        );
        if (["not sent", "absent"].includes(situation)) {
          q.outbox.drain({
            lookup: () => ({ kind: "unknown" }),
            apply() {
              if (situation === "absent") throw Error("lost");
              throw new NotSent();
            },
          });
        }
        if (situation === "uncertain") service.loseReply = "github";
        if (["uncertain", "received"].includes(situation)) {
          q.outbox.drain(
            service,
          );
        }
        eq(q.reopen(1, "regression", "additional evidence"), true);
        q.receive(opened(2));
        const delivered = ["uncertain", "received"].includes(situation);
        eq(
          q.claimCandidate()?.issue,
          delivered || situation === "absent" ? 2 : 1,
        );
        if (situation === "absent") {
          q.outbox.drain({
            lookup: () => ({ kind: "absent" }),
            apply: (k, o) => service.apply(k, o),
          });
        }
        q.outbox.drain(service);
        q.outbox.drain(service);
        eq(q.claimCandidate()?.issue, 1);
        eq(q.outbox.pending().length, 0);
        eq(
          service.effects().filter((r) => r.ref === "github/1").map((r) =>
            r.event
          ).join(),
          delivered ? "closed,reopened" : "",
        );
      } finally {
        q.close();
        service.close();
      }
    },
  );
}
