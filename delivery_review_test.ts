import { TrackingFixture } from "./testing/services.ts";
import { trackingAdapter } from "./tracking.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { DatabaseSync } from "node:sqlite";
import { dashboardApi } from "./dashboard.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { NotSent } from "./outbox.ts";
import type { Principal } from "./controls.ts";
import type { DeliveryException } from "./ui/delivery_types.ts";

const origin = "https://dashboard.invalid";
const operator: Principal = {
  id: "google/manager",
  grants: ["view", "decision"],
};
function client(q: Queue, who = operator) {
  const api = dashboardApi({
    origin,
    queue: q,
    worker: "supervised",
    identify: () => who,
  });
  return async (
    item?: DeliveryException,
    id: string | undefined = crypto.randomUUID(),
    reason = "private-reason",
  ) => {
    const headers = new Headers({ origin, "Content-Type": "text/plain" });
    if (id) headers.set("X-Steward-Command", id);
    if (item) headers.set("X-Steward-Revision", String(item.revision));
    return await api(
      new Request(origin + "/api", {
        headers,
        method: item ? "POST" : "GET",
        body: item
          ? "/redeliver #" + item.issue + " " + item.source + " " + reason
          : undefined,
      }),
    );
  };
}
function check(v: unknown): asserts v {
  if (!v) throw Error("Delivery review failed");
}
async function disk(test: (file: string) => Promise<void>) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  try {
    await test(path);
  } finally {
    Deno.removeSync(path);
  }
}
Deno.test("上限到達でも未確定なら照合だけ行い、未送信確定後の判断を再起動後も一度だけ反映", () =>
  disk(async (path) => {
    let q = new Queue(path);
    const keys: string[] = [];
    try {
      q.receive(opened(1));
      const adapter = {
        apply: (key: string) => {
          keys.push(key);
          if (keys.length <= 2) throw new NotSent();
          throw Error("private-error");
        },
        lookup: () => ({ kind: "unknown" as const }),
      };
      for (let i = 0; i < 4; i++) {
        await q.outbox.drainRoutes(() => adapter, false, "discord");
      }
      check(keys.length === 3 && new Set(keys).size === 1);
      const [unknown] = q.deliveryReviews.list();
      check(unknown.state === "uncertain" && !unknown.source);
      const api = client(q);
      check((await api({ ...unknown, source: "a".repeat(64) })).status === 409);
      await q.outbox.drainRoutes(
        () => ({ ...adapter, lookup: () => ({ kind: "absent" as const }) }),
        false,
        "discord",
      );
      const [item] = q.deliveryReviews.list();
      check(
        item.source && item.state === "exhausted" &&
          item.target === "discord" && item.kind === "opened",
      );
      const id = crypto.randomUUID();
      check((await api(item, "")).status === 428);
      check((await api(item, id)).status === 200 && keys.length === 3);
      q.close();
      q = new Queue(path);
      const next = client(q);
      check(
        (await next(item, id)).status === 200 &&
          (await next(item)).status === 409,
      );
      check((await next(item, id, "other")).status === 409);
      const data = await (await next(undefined, id)).text();
      check(
        !data.includes("private-") && !data.includes(keys[0]) &&
          JSON.parse(data).commandResult.allowed,
      );
      const op = q.outbox.pending("discord")[0];
      check(op.tries === 0 && op.generation === 1);
      await q.outbox.drainRoutes(
        () => ({
          ...adapter,
          apply: (key) => {
            keys.push(key);
            return "confirmed";
          },
        }),
        false,
        "discord",
      );
      check(
        Number(keys.length) === 4 && keys[3] === keys[0] &&
          !q.outbox.pending("discord").length,
      );
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        check(
          db.prepare(
            "SELECT count(*) n FROM delivery_reviews WHERE reason='private-reason'",
          ).get()?.n === 1,
        );
      } finally {
        db.close();
      }
    } finally {
      q.close();
    }
  }));
Deno.test("応答消失・取下げ・機密・再審査と未送信の上限を混同せず、古い判断で別予約を解除しない", () =>
  disk(async (path) => {
    const q = new Queue(path), db = new DatabaseSync(path);
    try {
      for (const i of [1, 2, 3]) q.receive(opened(i));
      q.receive(opened(77), false, "secret", "security");
      q.outbox.reserve(77, "private-event", ["discord"], "private-message");
      q.outbox.reserve(1, "private-event", ["github"], "private-message");
      db.exec(
        "UPDATE operations SET tries=3,error='not sent';UPDATE operations SET withdrawn=1,error=NULL WHERE issue=2 AND target='discord';UPDATE operations SET error='private-error' WHERE issue=3",
      );
      const api = client(q);
      const text = await (await api()).text();
      check(!text.includes("private-") && !text.includes("Floorp/discord/"));
      const items: DeliveryException[] = JSON.parse(text).deliveryExceptions;
      check(
        items.every((i) => i.issue !== 77) && items.some((i) =>
          i.state === "withdrawn" && !i.source
        ) && items.some((i) => i.kind === "other" && !i.source),
      );
      check(
        items.filter((i) => i.issue === 3).every((i) =>
          i.state === "uncertain" && !i.source
        ),
      );
      const viewer = client(q, { id: "viewer", grants: ["view"] });
      check(!(await (await viewer()).json()).deliveryExceptions);
      const item = items.find((i) => i.issue === 1 && i.target === "discord")!;
      check(item.source && (await viewer(item)).status === 403);
      check(
        (await api({ ...item, issue: 2, revision: q.revision(2) })).status ===
          409,
      );
      check(q.requestMode("paused") && (await api(item)).status === 409);
      check(q.requestMode("running") && (await api(item)).status === 409);
      const current = q.deliveryReviews.list().find((i) =>
        i.issue === 1 && i.target === "discord"
      )!;
      db.exec(
        "UPDATE operations SET payload='changed' WHERE issue=1 AND target='discord'",
      );
      check((await api(current)).status === 409);
      const changed = q.deliveryReviews.list().find((i) =>
        i.issue === 1 && i.target === "discord"
      )!;
      db.exec(
        "UPDATE operations SET withdrawn=1 WHERE issue=1 AND target='discord'",
      );
      check((await api(changed)).status === 409);
      check(
        !db.prepare("SELECT 1 FROM delivery_reviews").get() &&
          !db.prepare("SELECT 1 FROM operations WHERE tries<>3").get(),
      );
    } finally {
      db.close();
      q.close();
    }
  }));
Deno.test("同じ案件・種別の複数予約を区別し、判断記録の書込失敗と再審査では枠を戻さない", () =>
  disk(async (path) => {
    const q = new Queue(path), db = new DatabaseSync(path);
    try {
      q.receive(opened(1));
      q.outbox.reserve(1, "knowledge", ["confluence"], "private-first");
      q.outbox.reserve(1, "knowledge", ["confluence"], "private-second");
      db.exec(
        "UPDATE operations SET tries=3,error='not sent' WHERE event='knowledge'",
      );
      const api = client(q);
      const [a, b] = q.deliveryReviews.list();
      check(
        a.source && b.source && a.source !== b.source &&
          a.reservation !== b.reservation,
      );
      db.exec(
        "CREATE TRIGGER disk_failure BEFORE INSERT ON delivery_reviews BEGIN SELECT RAISE(ABORT,'fixture');END",
      );
      const id = crypto.randomUUID();
      check(
        (await api(b, id)).status === 503 &&
          q.deliveryReviews.list().length === 2 &&
          !q.commandResult(operator.id, id),
      );
      db.exec("DROP TRIGGER disk_failure");
      for (
        const table of [
          "delivery_reviews",
          "delivery_review_context",
          "dashboard_commands",
          "audit",
        ]
      ) {
        db.exec(
          `CREATE TRIGGER skipped BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE);END`,
        );
        try {
          check(
            (await api(b, id)).status === 503 &&
              !q.commandResult(operator.id, id) &&
              q.deliveryReviews.list()[1]?.source === b.source &&
              !db.prepare("SELECT 1 FROM delivery_reviews").get() &&
              !db.prepare("SELECT 1 FROM delivery_review_context").get() &&
              !db.prepare("SELECT 1 FROM audit WHERE action='delivery-retry'")
                .get(),
          );
        } finally {
          db.exec("DROP TRIGGER skipped");
        }
      }
      check(
        (await api(b, id)).status === 200 &&
          q.deliveryReviews.list()[0].source === a.source,
      );
      check(q.commandResult(operator.id, id)?.action === "delivery-retry");
      q.github.observe({
        issue: 1,
        delivery: "edited",
        action: "edited",
        state: "open",
        assigned: false,
        updatedAt: "2026-12-10T12:00:00Z",
      });
      check(!q.deliveryReviews.list().length && (await api(a)).status === 409);
      check(!JSON.stringify(await (await api()).json()).includes(a.source));
      check(
        q.outbox.pending().find((op) => op.id === a.reservation)?.tries === 3,
      );
    } finally {
      db.close();
      q.close();
    }
  }));
Deno.test("隔離コピーは再試行の判断と予約・世代・登録結果を照合し、判断を配信成功に数えない", () =>
  disk(async (path) => {
    const q = new Queue(path);
    try {
      q.receive(opened(1));
      const pass = () =>
        q.outbox.drainRoutes(
          () => ({
            lookup: () => ({ kind: "unknown" }),
            apply: () => {
              throw new NotSent();
            },
          }),
          false,
          "jira",
        );
      const inspect = (sql?: string) => {
        const copy = path + "-copy";
        Deno.copyFileSync(path, copy);
        try {
          if (sql) {
            const db = new DatabaseSync(copy);
            try {
              db.exec(sql);
            } finally {
              db.close();
            }
          }
          const before = snapshotDigest(copy);
          const result = inspectSnapshot(copy, before);
          check(
            snapshotDigest(copy) === before &&
              !JSON.stringify(result).includes("private"),
          );
          return result;
        } finally {
          Deno.removeSync(copy);
        }
      };
      for (let n = 1; n <= 2; n++) {
        for (let i = 0; i < 3; i++) await pass();
        const [review] = q.deliveryReviews.list();
        check((await client(q)(review)).status === 200);
        const result = inspect();
        check(
          result?.deliveryRetries === n && result.outstanding === 3 &&
            !result.releaseAllowed,
        );
      }
      for (
        const mutation of [
          "DROP TABLE delivery_review_context",
          "UPDATE audit SET actor='other' WHERE action='delivery-retry'",
          "UPDATE audit SET before='{}',after='{}' WHERE action='delivery-retry'",
          "DELETE FROM delivery_review_context",
          "DELETE FROM delivery_reviews",
          "DELETE FROM dashboard_commands",
          "DELETE FROM audit",
          "UPDATE delivery_reviews SET reason='other'",
          "UPDATE operations SET payload='other' WHERE target='jira'",
          "UPDATE operations SET generation=1 WHERE target='jira'",
        ]
      ) check(inspect(mutation) === null);
      await q.outbox.drainRoutes(
        () => ({
          lookup: () => ({ kind: "unknown" }),
          apply: () => "confirmed",
        }),
        false,
        "jira",
      );
      check(inspect()?.deliveryRetries === 2 && inspect()?.outstanding === 2);
    } finally {
      q.close();
    }
  }));
Deno.test("配信の例外は新着を挟んでも予約番号で区切り、前のページの判断は個別に再確認", () =>
  disk(async (path) => {
    const q = new Queue(path), db = new DatabaseSync(path);
    try {
      const seed = (i: number) => {
        q.receive(opened(i));
        db.prepare(
          "UPDATE operations SET tries=3,error='not sent' WHERE issue=?",
        ).run(i);
      };
      for (let i = 1; i <= 19; i++) seed(i);
      q.receive(opened(99), false, "private", "security");
      q.outbox.reserve(99, "private-event", ["discord"], "private");
      db.exec("UPDATE operations SET tries=3,error='not sent' WHERE issue=99");
      const api = dashboardApi({
        origin,
        queue: q,
        worker: "supervised",
        identify: () => operator,
      });
      const fetchPage = (cursor: string) =>
        api(
          new Request(origin + "/api", {
            headers: { "X-Steward-Delivery-Before": cursor },
          }),
        );
      const original = q.deliveryReviews.list();
      const first = await (await client(q)()).json();
      check(
        first.deliveryExceptions.length === 25 &&
          first.deliveryNext === first.deliveryExceptions.at(-1).reservation,
      );
      seed(30);
      const second = await (await fetchPage(first.deliveryNext)).json();
      const third = await (await fetchPage(second.deliveryNext)).json();
      check(
        second.deliveryExceptions.length === 25 &&
          third.deliveryExceptions.length === 7 && third.deliveryNext === null,
      );
      const actual = [
        ...first.deliveryExceptions,
        ...second.deliveryExceptions,
        ...third.deliveryExceptions,
      ];
      check(JSON.stringify(actual) === JSON.stringify(original.reverse()));
      check(
        (await fetchPage("0")).status === 400 &&
          (await fetchPage("9007199254740992")).status === 400,
      );
      check((await client(q)(actual.at(-1))).status === 200);
      check(
        (await (await fetchPage("1")).json()).deliveryExceptions.length === 0,
      );
    } finally {
      db.close();
      q.close();
    }
  }));
Deno.test("相互リンクの未送信確定後に再予約し、受領消失と再起動後も Jira への追記は一回", () =>
  disk(async (path) => {
    let q = new Queue(path), ledger = new TrackingLedger(path);
    const mock = new TrackingFixture();
    const pass = async () => {
      const adapter = trackingAdapter(ledger, mock.options(q));
      await q.outbox.drainRoutes((op) =>
        op.target === "jira" || op.target === "confluence" ? adapter : undefined
      );
    };
    try {
      q.receive(opened(88));
      await pass();
      mock.allow = false;
      for (let n = 0; n < 3; n++) await pass();
      const [item] = (await (await client(q)()).json()).deliveryExceptions;
      check(
        item.kind === "tracking-link" && item.target === "jira" &&
          item.tries === 3 && item.source && mock.writes.length === 2,
      );
      const id = crypto.randomUUID();
      check((await client(q)(item, id)).status === 200);
      mock.allow = true;
      mock.lose = true;
      await pass();
      check(q.deliveryReviews.list()[0].state === "uncertain");
      q.close();
      ledger.close();
      q = new Queue(path);
      ledger = new TrackingLedger(path);
      check((await client(q)(item, id)).status === 200);
      await pass();
      await pass();
      check(
        !q.deliveryReviews.list().length && !q.outbox.pending("jira").length &&
          !q.outbox.pending("confluence").length,
      );
      check(
        Number(mock.writes.length) === 3 && mock.comments.length === 1 &&
          JSON.stringify(mock.comments).includes("pageId=25"),
      );
    } finally {
      q.close();
      ledger.close();
    }
  }));
