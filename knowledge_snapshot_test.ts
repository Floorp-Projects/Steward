import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { knowledgeDelivery, KnowledgeLedger } from "./knowledge_delivery.ts";
import { KnowledgeFixture } from "./testing/knowledge.ts";
import { inspectKnowledge } from "./knowledge_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Knowledge snapshot mismatch");
}
Deno.test("知識ページの別時点コピー、出典欠落、版飛びを拒否し、機能別に不明と受領済みを区別", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const temp = () => Deno.makeTempFileSync({ dir: ".test" });
  const queue = temp(), ledger = temp(), oldQ = temp(), oldL = temp();
  const wiki = new KnowledgeFixture();
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = (a = queue, b = ledger) => inspectKnowledge(copy(a), copy(b));
  async function pass(mode: "first" | "interrupted" | "done") {
    const q = new Queue(queue), l = new KnowledgeLedger(ledger);
    try {
      if (mode === "first") {
        q.receive(opened(3));
        check(q.note(3, "tabs", "verified", "source/3", "internal", "private"));
        check(
          q.github.observe({
            issue: 3,
            action: "edited",
            updatedAt: "2026-12-01T12:00:00Z",
            assigned: false,
            state: "open",
            delivery: "edit",
          }),
        );
        check(
          q.github.confirm(3, q.github.get(3)!.revision, "security") ===
            "security",
        );
        for (const n of [1, 2]) q.receive(opened(n));
        for (
          const [issue, feature] of [[1, "tabs"], [2, "tabs"], [
            1,
            "search",
          ]] as const
        ) {
          check(
            q.note(
              issue,
              feature,
              "verified",
              "source/" + issue,
              "internal",
              "private",
            ),
          );
          await wiki.review(q.outbox.pending().at(-1)!);
        }
      }
      const adapter = knowledgeDelivery(l, wiki.options());
      await q.outbox.drainRoutes((op) => {
        if (op.event !== "knowledge") return;
        if (mode === "first" && JSON.parse(op.payload).feature === "search") {
          return;
        }
        return {
          lookup: adapter.lookup,
          async apply(key, op) {
            wiki.lose = mode === "first";
            const receipt = await adapter.apply(key, op);
            if (mode === "interrupted" && op.issue === 2) {
              throw Error("Acknowledgement lost");
            }
            return receipt;
          },
        };
      }, true);
    } finally {
      q.close();
      l.close();
    }
  }
  try {
    await pass("first");
    const first = await inspect();
    check(first?.withdrawn === 1);
    check(
      first && first.features === 2 && first.uncertain === 1 &&
        first.queued === 2 && !first.releaseAllowed,
    );
    Deno.copyFileSync(queue, oldQ);
    Deno.copyFileSync(ledger, oldL);
    await pass("interrupted");
    const partial = await inspect();
    check(
      partial?.confirmed === 2 && partial.awaitingAck === 1 &&
        !partial.uncertain && !partial.queued,
    );
    wiki.approvals.clear();
    await pass("done");
    const done = await inspect();
    check(
      done?.confirmed === 3 && done.features === 2 && !done.releaseAllowed &&
        wiki.writes.length === 3,
    );
    check(!await inspect(oldQ, ledger));
    check(!await inspect(queue, oldL));
    for (
      const [path, sql] of [
        [
          ledger,
          "INSERT INTO creation_hints VALUES('knowledge_steps','missing','23')",
        ],
        [
          ledger,
          "INSERT OR REPLACE INTO creation_hints SELECT 'knowledge_steps', operation,'9999' FROM knowledge_steps ORDER BY serial LIMIT 1",
        ],
        [
          ledger,
          "INSERT OR REPLACE INTO creation_hints SELECT 'knowledge_steps',operation,json_extract(result,'$.id') FROM knowledge_steps WHERE json_type(intent,'$.prior')='object'",
        ],
        [queue, "UPDATE knowledge SET source='another' WHERE id=2"],
        [queue, "DELETE FROM history WHERE event='knowledge' AND issue=1"],
        [
          queue,
          "UPDATE operations SET receipt='other' WHERE event='knowledge'",
        ],
        [queue, "DELETE FROM operations WHERE event='knowledge' AND issue=2"],
        [ledger, "DELETE FROM knowledge_steps WHERE note=3"],
        [
          ledger,
          "UPDATE knowledge_steps SET intent=json_set(intent,'$.prior.version',9) WHERE note=3",
        ],
        [ledger, "UPDATE knowledge_steps SET feature='other' WHERE note=3"],
        [
          ledger,
          "UPDATE knowledge_steps SET result=json_set(result,'$.version',9) WHERE note=3",
        ],
      ]
    ) {
      Deno.copyFileSync(path, oldQ);
      const db = new DatabaseSync(oldQ);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      check(
        !await (path === queue ? inspect(oldQ, ledger) : inspect(queue, oldQ)),
      );
    }
    check(JSON.stringify(await inspect()) === JSON.stringify(done));
  } finally {
    for (const file of [queue, ledger, oldQ, oldL]) Deno.removeSync(file);
  }
});
