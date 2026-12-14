import { dashboardApi } from "./dashboard.ts";
import { opened } from "./demo.ts";
import { KnowledgeLedger } from "./knowledge_ledger.ts";
import { Queue } from "./queue.ts";
import { deliverServices } from "./service_delivery.ts";
import { KnowledgeFixture } from "./testing/knowledge.ts";
function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected knowledge dashboard result");
}
Deno.test("知識掲載の集計は全出典の閲覧者に限定し、先頭の承認待ちと再掲の保留を区別する", async () => {
  const queue = new Queue(),
    ledger = new KnowledgeLedger(":memory:"),
    wiki = new KnowledgeFixture();
  const origin = "https://dashboard.invalid",
    signal = new AbortController().signal;
  const allowed = new Set([1, 2]);
  const knowledge = {
    ...wiki.options(),
    ledger,
    canView: (actor: string, issue: number) =>
      actor === "viewer" && allowed.has(issue),
  };
  const dashboard = dashboardApi({
    origin,
    queue,
    worker: "supervised",
    identify: () => ({ id: "viewer", grants: ["view"] }),
    knowledge,
  });
  const status = async () => {
    const response = await dashboard(new Request(origin + "/api"));
    check(response.ok);
    const data = await response.json();
    for (
      const hidden of [
        "private-note",
        "private-feature",
        "private-source",
        "private-author",
        "掲載担当",
        "approvedDigest",
      ]
    ) check(!JSON.stringify(data).includes(hidden));
    return data.knowledge;
  };
  const note = (issue: number) => {
    check(
      queue.note(
        issue,
        "private-feature",
        "verified",
        "private-source",
        "private-author",
        "private-note",
      ),
    );
    return queue.outbox.pending().filter((op) => op.event === "knowledge").at(
      -1,
    )!;
  };
  try {
    for (const issue of [1, 2]) queue.receive(opened(issue));
    const first = note(1);
    await wiki.review(first);
    await deliverServices(queue, { knowledge }, signal);
    const reads = wiki.reads;
    const next = note(2);
    note(2);
    check((await status()).waiting === 1);
    await wiki.review(next);
    const approval = wiki.approvals.get(next.id)!;
    wiki.approvals.set(next.id, { ...approval, approvedDigest: "wrong" });
    check((await status()).mismatch === 1);
    wiki.approvals.set(next.id, approval);
    wiki.approvals.delete(first.id);
    check((await status()).previous === 1);
    allowed.delete(1);
    check((await status()).previous === 0);
    allowed.add(1);
    await wiki.review(first);
    check((await status()).previous === 0 && wiki.reads === reads);
    wiki.lose = true;
    await deliverServices(queue, { knowledge }, signal);
    check((await status()).waiting === 0);
    wiki.lose = false;
    await deliverServices(queue, { knowledge }, signal);
    check((await status()).waiting === 1);
    knowledge.canView = () => {
      throw Error("Unavailable");
    };
    check(await status() === null);
  } finally {
    queue.close();
    ledger.close();
  }
});
