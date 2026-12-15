import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import { knowledgeFor } from "./knowledge.ts";
import { KnowledgeLedger } from "./knowledge_delivery.ts";
import { Queue } from "./queue.ts";
import { deliverServices } from "./service_delivery.ts";
import { KnowledgeFixture } from "./testing/knowledge.ts";
import { TrackingFixture } from "./testing/services.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + " got " + a);
}
const signal = new AbortController().signal;
Deno.test("掲載前に隔離して撤回した別案件の知識は本文に含めず同じ機能を進める", async () => {
  const q = new Queue(),
    ledger = new KnowledgeLedger(":memory:"),
    wiki = new KnowledgeFixture();
  try {
    for (const n of [1, 2]) {
      q.receive(opened(n));
      eq(q.note(n, "tabs", "verified", "doc/" + n, "actor", "internal"), true);
    }
    eq(
      q.github.observe({
        issue: 1,
        action: "edited",
        updatedAt: "2026-12-01T12:00:00Z",
        assigned: false,
        state: "open",
        delivery: "edit",
      }),
      true,
    );
    eq(q.github.confirm(1, q.github.get(1)!.revision, "security"), "security");
    const [next] = q.outbox.pending().filter((o) => o.event === "knowledge");
    eq(next.issue, 2);
    await wiki.review(next);
    await deliverServices(
      q,
      { knowledge: { ...wiki.options(), ledger } },
      signal,
    );
    eq(wiki.writes.length, 1);
    const page = wiki.pages.get("100")!;
    eq(page.value.includes("doc/1"), false);
    eq(page.value.includes("doc/2"), true);
  } finally {
    q.close();
    ledger.close();
  }
});
Deno.test("機能ページの再掲は全掲載分の承認と原典を再確認し、撤回・内容不一致なら送信枠を保持", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    ledger = new KnowledgeLedger(path),
    db = new DatabaseSync(path);
  const wiki = new KnowledgeFixture();
  const run = () =>
    deliverServices(q, { knowledge: { ...wiki.options(), ledger } }, signal);
  const pending = () =>
    q.outbox.pending().filter((o) => o.event === "knowledge");
  try {
    for (const issue of [1, 2]) {
      q.receive(opened(issue));
      eq(
        q.note(issue, "tabs", "verified", "doc/" + issue, "actor", "private"),
        true,
      );
    }
    const [first, next] = pending();
    await wiki.review(first);
    await run();
    eq(wiki.writes.length, 1);
    await wiki.review(next);
    const approval = wiki.approvals.get(first.id)!;
    wiki.approvals.delete(first.id);
    const reads = wiki.reads;
    await run();
    eq(wiki.reads, reads);
    eq(pending()[0].tries, 0);
    wiki.approvals.set(first.id, approval);
    db.exec(
      "INSERT OR REPLACE INTO creation_hints SELECT 'knowledge_steps',operation,'99999' FROM knowledge_steps",
    );
    await run();
    eq(wiki.reads, reads);
    eq(wiki.writes.length, 1);
    eq(pending()[0].tries, 0);
    db.exec(
      "INSERT OR REPLACE INTO creation_hints SELECT 'knowledge_steps',operation,json_extract(result,'$.id') FROM knowledge_steps",
    );
    const missing = new KnowledgeLedger(":memory:");
    try {
      wiki.hidden = true;
      await deliverServices(q, {
        knowledge: { ...wiki.options(), ledger: missing },
      }, signal);
      eq(wiki.reads, reads);
      eq(pending()[0].tries, 0);
    } finally {
      missing.close();
      wiki.hidden = false;
    }
    for (const issue of [1, 2]) {
      const update = db.prepare("UPDATE knowledge SET source=? WHERE issue=?");
      update.run("different", issue);
      await run();
      eq(wiki.reads, reads);
      eq(pending()[0].tries, 0);
      update.run("doc/" + issue, issue);
    }
    wiki.duringRead = () =>
      wiki.approvals.set(first.id, { ...approval, summary: "changed" });
    await run();
    eq(wiki.writes.length, 1);
    eq(pending()[0].tries, 0);
    wiki.duringRead = () => {};
    wiki.approvals.set(first.id, approval);
    await run();
    eq(wiki.writes.length, 2);
    eq(pending().length, 0);
  } finally {
    q.close();
    ledger.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("機能毎の知識は案件ページから独立し、同じ機能は別案件でも承認と受領を追い越さない", async () => {
  const q = new Queue(),
    tracking = new TrackingLedger(":memory:"),
    notes = new KnowledgeLedger(":memory:");
  const cloud = new TrackingFixture(), wiki = new KnowledgeFixture();
  try {
    q.receive(opened(88));
    eq(q.note(88, "tabs", "hypothesis", "doc/1", "actor", "private"), true);
    const route = {
      tracking: { ...cloud.options(q), ledger: tracking, spaceKey: "DEMO" },
    };
    await deliverServices(q, route, signal);
    await deliverServices(q, route, signal);
    eq(
      q.outbox.pending().filter((o) => o.target !== "discord").map((o) =>
        o.event
      ).join(),
      "knowledge",
    );
    eq(cloud.page.includes("/browse/DEMO-1"), true);
    q.receive(opened(89));
    eq(q.note(89, "tabs", "verified", "doc/2", "actor", "private"), true);
    eq(q.note(89, "side", "approved", "doc/3", "actor", "private"), true);
    const pending = () =>
      q.outbox.pending().filter((o) => o.event === "knowledge");
    const [a, b, c] = pending();
    const run = () =>
      deliverServices(
        q,
        { knowledge: { ...wiki.options(), ledger: notes } },
        signal,
      );
    await wiki.review(b);
    await wiki.review(c);
    await run();
    eq(wiki.writes.length, 1);
    eq(pending().map((o) => o.id).join(), [a.id, b.id].join());
    eq(pending().every((o) => o.tries === 0), true);
    await wiki.review(a);
    wiki.lose = true;
    await run();
    eq(pending()[0].uncertain, true);
    eq(pending()[1].tries, 0);
    wiki.lose = false;
    wiki.hidden = true;
    await run();
    eq(wiki.writes.length, 2);
    wiki.hidden = false;
    await run();
    eq(wiki.writes.length, 3);
    eq(pending().length, 0);
    const tabs = [...wiki.pages.values()].find((p) =>
      p.title.endsWith("tabs")
    )!;
    eq(tabs.version, 2);
    eq(tabs.value.includes("private"), false);
    eq(tabs.value.indexOf("doc/1") < tabs.value.indexOf("doc/2"), true);
    eq(
      q.github.observe({
        issue: 88,
        action: "edited",
        updatedAt: "2026-12-01T12:00:00Z",
        assigned: false,
        state: "open",
        delivery: "new",
      }),
      true,
    );
    eq(knowledgeFor(q, "tabs").hypothesis.length, 0);
    eq(knowledgeFor(q, "tabs").verified.length, 1);
    eq(q.note(89, "tabs", "approved", "doc/4", "actor", "private"), true);
    await wiki.review(pending()[0]);
    for (let i = 0; i < 4; i++) await run();
    eq(wiki.writes.length, 3);
    eq(pending().length, 1);
    eq(pending()[0].tries, 0);
  } finally {
    notes.close();
    tracking.close();
    q.close();
  }
});
