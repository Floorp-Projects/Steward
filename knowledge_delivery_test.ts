import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import { inspectKnowledge } from "./knowledge_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import {
  knowledgeDelivery,
  KnowledgeLedger,
  knowledgeReady,
  previewKnowledge,
} from "./knowledge_delivery.ts";
import { NotSent, type Operation } from "./outbox.ts";
import { Queue } from "./queue.ts";
import { KnowledgeFixture } from "./testing/knowledge.ts";
import { pages, site } from "./testing/services.ts";
import { CloudTracking } from "./tracking_cloud.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Knowledge contract mismatch");
}
async function failed(fn: () => unknown, notSent = false) {
  try {
    await fn();
  } catch (error) {
    check(error instanceof Error && (error instanceof NotSent) === notSent);
    return;
  }
  throw Error("Expected a refusal");
}
const key = (op: Operation) => "Floorp/confluence/" + op.issue + "/" + op.id;
function open(path = ":memory:") {
  const q = new Queue(path);
  q.receive(opened(1));
  q.receive(opened(2));
  q.outbox.drain({
    apply: () => "fixture",
    lookup: () => ({ kind: "unknown" }),
  });
  return q;
}
function note(
  q: Queue,
  issue = 1,
  feature = "タブ",
  status: Parameters<Queue["note"]>[2] = "verified",
) {
  check(
    q.note(
      issue,
      feature,
      status,
      "source/" + issue + "<&>",
      "internal-author",
      "internal-note",
    ),
  );
  const op = q.outbox.pending().at(-1)!;
  check(op.event === "knowledge" && op.issue === issue);
  return op;
}
async function fixture(
  test: (
    q: Queue,
    ledger: KnowledgeLedger,
    w: KnowledgeFixture,
  ) => Promise<void>,
) {
  const q = open(), ledger = new KnowledgeLedger(":memory:");
  try {
    await test(q, ledger, new KnowledgeFixture());
  } finally {
    ledger.close();
    q.close();
  }
}
for (
  const phase of [
    "commit-busy",
    "busy",
    "approval",
    "retention",
    "guard",
    "receipt",
  ]
) {
  Deno.test(
    "機能別ページの追記予約中の競合と受領保存失敗を区別する " + phase,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" }),
        store = path + ".knowledge";
      const peer = new DatabaseSync(store), w = new KnowledgeFixture();
      let q = open(path), ledger = new KnowledgeLedger(store);
      try {
        const initial = await w.review(note(q, 1));
        await q.outbox.drainAsync(knowledgeDelivery(ledger, w.options()));
        const op = note(q, 2), append = await w.review(op);
        const begin = ledger.begin.bind(ledger);
        let changed = false;
        ledger.begin = (...args) => {
          changed = true;
          if (phase === "commit-busy") {
            peer.exec("BEGIN; SELECT 1 FROM knowledge_steps");
          }
          if (phase === "busy") peer.exec("BEGIN IMMEDIATE");
          if (phase === "approval") w.approvals.delete(op.id);
          const result = begin(...args);
          if (phase === "receipt") peer.exec("BEGIN IMMEDIATE");
          return result;
        };
        await q.outbox.drainAsync(knowledgeDelivery(ledger, {
          ...w.options(),
          canRetain: (id) => !(changed && phase === "retention" && id === 1),
        }, () => ({
          verify: () => Promise.resolve(true),
          current: () => !(changed && phase === "guard"),
        })));
        check(changed);
        const pending = q.outbox.pending()[0];
        check(
          pending.tries === Number(phase === "receipt") &&
            pending.uncertain === (phase === "receipt"),
        );
        check(w.writes.length === (phase === "receipt" ? 2 : 1));
        check(!!ledger.get(key(op)) === (phase === "receipt"));
        if (peer.isTransaction) {
          peer.exec("ROLLBACK");
        }
        q.close();
        ledger.close();
        q = new Queue(path);
        ledger = new KnowledgeLedger(store);
        if (phase === "receipt") w.approvals.clear();
        else await w.review(op);
        await q.outbox.drainAsync(knowledgeDelivery(ledger, w.options()));
        check(!q.outbox.pending().length && w.writes.length === 2);
        check(w.pages.get("100")?.value === initial.entry + append.entry);
      } finally {
        peer.close();
        q.close();
        ledger.close();
        Deno.removeSync(path);
        Deno.removeSync(store);
      }
    },
  );
}

Deno.test("ページ作成の検索反映が遅れても応答 ID を再起動後に照合し、同名同文の別ページでは確定しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = open(path), ledger = new KnowledgeLedger(path);
  const w = new KnowledgeFixture();
  const pass = () =>
    q.outbox.drainAsync(knowledgeDelivery(ledger, w.options()));
  try {
    const op = note(q);
    await w.review(op);
    w.duringWrite = () => w.hidden = true;
    await pass();
    check(w.writes.length === 1 && q.outbox.pending()[0]?.uncertain);
    q.close();
    ledger.close();
    q = new Queue(path);
    ledger = new KnowledgeLedger(path);
    const original = w.pages.get("100")!;
    w.pages.clear();
    w.pages.set("999", { ...original, id: "999" });
    w.hidden = false;
    await pass();
    check(q.outbox.pending()[0]?.uncertain && !ledger.get(key(op))?.result);
    w.pages.clear();
    w.pages.set("100", original);
    await pass();
    check(
      !q.outbox.pending().length && ledger.get(key(op))?.result?.id === "100" &&
        w.writes.length === 1,
    );
  } finally {
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
});

Deno.test("機能ごとに案件横断で版を積み、出典、区分と審査済みの文面だけを残す", () =>
  fixture(async (q, ledger, w) => {
    const states = [
      "hypothesis",
      "verified",
      "approved",
      "obsolete",
      "conflict",
    ] as const;
    const ops = states.map((s, i) => note(q, i % 2 + 1, "タブ", s));
    const other = note(q, 1, "検索");
    const previews = [];
    for (const op of [...ops, other]) previews.push(await w.review(op));
    const adapter = knowledgeDelivery(ledger, w.options());
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending().length === 0);
    check(w.pages.size === 2 && w.writes.length === 6);
    const first = w.pages.get("100")!;
    check(first.version === 5 && first.title === previews[0].title);
    check(first.value === previews.slice(0, 5).map((p) => p.entry).join(""));
    check(
      !first.value.includes("internal-") &&
        first.value.includes("source/2&lt;&amp;&gt;") &&
        first.value.includes("審査文 &lt;&amp;&gt;"),
    );
    for (const status of ["仮説", "検証済み", "承認済み", "陳腐化", "矛盾"]) {
      check(first.value.includes(status));
    }
    check(w.pages.get("101")?.value === previews[5].entry);
    for (const [i, op] of ops.entries()) {
      const step = ledger.get(key(op));
      check(step?.result?.receipt === "confluence/100/" + (i + 1));
      check(
        !JSON.stringify(step).includes("internal-") &&
          !JSON.stringify(step).includes("審査文"),
      );
    }
    const reads = w.reads;
    check(await adapter.apply(key(ops[0]), ops[0]) === "confluence/100/1");
    check(w.reads === reads && w.writes.length === 6);
  }));

Deno.test("原文・出典・運用先・操作ごとに承認を照合し、原文の承認済み表示では送信しない", () =>
  fixture(async (q, ledger, w) => {
    const op = note(q, 1, "タブ", "approved");
    const adapter = knowledgeDelivery(ledger, w.options());
    check(!knowledgeReady(ledger, op, w.options()));
    await failed(() => adapter.apply(key(op), op), true);
    await w.review(op);
    check(knowledgeReady(ledger, op, w.options()));
    const doc = w.approvals.get(op.id)!;
    await failed(() => previewKnowledge(op, site, { ...doc, source: "wrong" }));
    await failed(() =>
      previewKnowledge(op, site, { ...doc, feature: "wrong" })
    );
    const data = JSON.parse(op.payload);
    for (
      const changed of [
        { summary: "other" },
        { issue: 2 },
        { actor: "stranger" },
        { status: "verified" },
        { knowledgeId: 3 },
      ]
    ) {
      await failed(
        () =>
          adapter.apply(key(op), {
            ...op,
            payload: JSON.stringify({ ...data, ...changed }),
          }),
        true,
      );
    }
    const another = knowledgeDelivery(ledger, {
      ...w.options(),
      site: { ...site, parentId: "333" },
    });
    await failed(() => another.apply(key(op), op), true);
    await failed(() => adapter.apply("Floorp/confluence/2/" + op.id, op), true);
    w.approvals.set(op.id, { ...doc, summary: "other" });
    check(!knowledgeReady(ledger, op, w.options()));
    await failed(() => adapter.apply(key(op), op), true);
    check(!w.reads && !w.writes.length && !ledger.get(key(op)));
  }));

Deno.test("検索後に承認・権限・過去の案件の公開可否が変われば全文の再掲を止める", () =>
  fixture(async (q, ledger, w) => {
    const first = note(q), second = note(q, 2);
    await w.review(first);
    await w.review(second);
    const blocked = new Set<number>();
    let allowed = true;
    const adapter = knowledgeDelivery(ledger, {
      ...w.options(),
      canWrite: (op, creating) => allowed && (op.id === first.id) === creating,
      canRetain: (issue) => !blocked.has(issue),
    });
    await adapter.apply(key(first), first);
    check(
      !knowledgeReady(ledger, second, {
        ...w.options(),
        canRetain: (issue) => issue !== 1,
      }),
    );
    check(knowledgeReady(ledger, second, w.options()));
    for (
      const change of [
        () => w.approvals.delete(second.id),
        () => {
          w.approvals.get(second.id)!.reviewer = "changed";
        },
        () => {
          allowed = false;
        },
        () => blocked.add(1),
        () => blocked.add(2),
      ]
    ) {
      await w.review(second);
      allowed = true;
      blocked.clear();
      w.duringRead = change;
      await failed(() => adapter.apply(key(second), second), true);
      check(!ledger.get(key(second)) && w.writes.length === 1);
    }
    w.duringRead = () => {};
    blocked.clear();
    check(await adapter.apply(key(second), second) === "confluence/100/2");
  }));

Deno.test("作成・追記の応答消失後は再起動しても照合だけで、承認撤回・一時不可視でも再送しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = open(path), ledger = new KnowledgeLedger(path);
  const w = new KnowledgeFixture();
  w.lose = true;
  try {
    for (const i of [1, 2]) {
      const op = note(q, i);
      await w.review(op);
      await q.outbox.drainAsync(knowledgeDelivery(ledger, w.options()));
      check(
        q.outbox.pending()[0].uncertain && !ledger.get(key(op))?.result &&
          w.writes.length === i,
      );
      q.close();
      ledger.close();
      const copy = { path, digest: snapshotDigest(path) };
      const report = await inspectKnowledge(copy, copy);
      check(
        report?.uncertain === 1 && report.confirmed === i - 1 &&
          !report.releaseAllowed,
      );
      q = new Queue(path);
      ledger = new KnowledgeLedger(path);
      w.approvals.clear();
      w.hidden = true;
      const adapter = knowledgeDelivery(ledger, w.options());
      await q.outbox.drainAsync(adapter);
      check(q.outbox.pending().length === 1 && w.writes.length === i);
      w.hidden = false;
      const page = w.pages.get("100")!, actual = { ...page };
      for (
        const changes of [{ value: "manual" }, { version: 9 }, {
          authorId: "other",
        }, { title: "other" }]
      ) {
        Object.assign(page, actual, changes);
        await q.outbox.drainAsync(adapter);
        check(q.outbox.pending().length === 1 && w.writes.length === i);
      }
      Object.assign(page, actual);
      const wrong = knowledgeDelivery(ledger, {
        ...w.options(),
        site: { ...site, spaceId: "987" },
      });
      check((await wrong.lookup(key(op), op)).kind === "unknown");
      check(
        (await adapter.lookup(key(op), { ...op, payload: op.payload + " " }))
          .kind === "unknown",
      );
      await q.outbox.drainAsync(adapter);
      check(
        q.outbox.pending().length === 0 &&
          ledger.get(key(op))?.result?.version === i,
      );
    }
    check(w.writes.join(",") === "POST " + pages + ",PUT " + pages + "/100");
  } finally {
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("同名記事・手動変更は引き取らず、版の競合後は別案件からも追記しない", () =>
  fixture(async (q, ledger, w) => {
    const op = note(q), next = note(q, 2), later = note(q);
    const { title } = await w.review(op);
    await w.review(next);
    await w.review(later);
    const adapter = knowledgeDelivery(ledger, w.options());
    w.pages.set("99", {
      id: "99",
      title,
      value: "unmanaged",
      version: 1,
      authorId: site.accountId,
    });
    await failed(() => adapter.apply(key(op), op), true);
    w.pages.clear();
    await adapter.apply(key(op), op);
    const page = w.pages.get("100")!, previous = page.value;
    page.value = "manual";
    await failed(() => adapter.apply(key(next), next), true);
    page.value = previous;
    w.duringWrite = () => {
      page.version++;
      page.value += "manual";
    };
    await failed(() => adapter.apply(key(next), next));
    check((await adapter.lookup(key(next), next)).kind === "unknown");
    await failed(() => adapter.apply(key(next), next));
    await failed(() => adapter.apply(key(later), later), true);
    check(w.writes.length === 2 && page.value === previous + "manual");
  }));

Deno.test("同じ操作を2つの接続で作成しても送信を一度に制限し、未確定の間は別機能だけ進める", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = open(path),
    a = new KnowledgeLedger(path),
    b = new KnowledgeLedger(path),
    w = new KnowledgeFixture();
  try {
    const op = note(q), blocked = note(q, 2), other = note(q, 2, "検索");
    for (const o of [op, blocked, other]) await w.review(o);
    const left = knowledgeDelivery(a, w.options()),
      right = knowledgeDelivery(b, w.options());
    w.lose = true;
    w.hidden = true;
    await Promise.allSettled([
      left.apply(key(op), op),
      right.apply(key(op), op),
    ]);
    check(w.writes.length === 1 && !b.get(key(op))?.result);
    await failed(() => right.apply(key(blocked), blocked), true);
    w.lose = false;
    w.hidden = false;
    check(await right.apply(key(other), other) === "confluence/101/1");
    check((await left.lookup(key(op), op)).kind === "confirmed");
    check(await right.apply(key(blocked), blocked) === "confluence/100/2");
  } finally {
    a.close();
    b.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("Confluence の検索結果が同期処理で期限を過ぎたら新規ページの準備を拒否する", async () => {
  let signal: AbortSignal | undefined;
  const cloud = new CloudTracking(site, (req) => {
    signal = req.signal;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    return Promise.resolve(Response.json({ results: [] }));
  }, 25);
  await failed(() => cloud.preparePage("Feature", "<p>item</p>"));
  check(signal?.aborted);
});

Deno.test("Confluence の通信や本文の読み込みが中断を無視しても期限で戻る", async () => {
  for (const stalledBody of [false, true]) {
    let signal: AbortSignal | undefined;
    const cloud = new CloudTracking(site, (req) => {
      signal = req.signal;
      return stalledBody
        ? Promise.resolve(
          new Response(new ReadableStream(), {
            headers: { "content-type": "application/json" },
          }),
        )
        : new Promise<Response>(() => {});
    }, 20);
    await failed(() => cloud.preparePage("Feature", "<p>item</p>"));
    check(signal?.aborted);
  }
});
