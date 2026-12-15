import { DatabaseSync } from "node:sqlite";
import { receiver } from "./github.ts";
import { opened } from "./demo.ts";
import { Queue, REPO } from "./queue.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + " got " + a);
}
Deno.test("受信APIの署名・配信対象・再起動・隔離と分類の一意性", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify", "sign"],
  );
  let q = new Queue(dir + "/db.sqlite");
  const send = async (
    n: number,
    id: string,
    installation = 7,
    tamper = false,
    repeated = false,
  ) => {
    const event = opened(n);
    const eventBody = JSON.stringify({
      ...event,
      installation: { id: installation },
      issue: {
        ...event.issue,
        body: "private",
        updated_at: "2026-12-10T12:00:00Z",
        assignees: n === 3 ? [{}] : [],
      },
    });
    const body = repeated
      ? eventBody.replace('"assignees":', '"assign\\u0065es":[{}],"assignees":')
      : eventBody;
    const sig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    ).toHex();
    return (await receiver(q, key, 7)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body: body + (tamper ? " " : ""),
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": id,
          "x-hub-signature-256": "sha256=" + sig,
        },
      }),
    )).status;
  };
  try {
    eq(await send(1, "a", 7, true), 401);
    eq(await send(1, "a", 55), 403);
    eq(await send(1, "a", 7, false, true), 400);
    eq(q.github.get(1), undefined);
    eq(await send(1, "a"), 202);
    eq(await send(2, "b"), 202);
    eq(await send(3, "c"), 202);
    q.close();
    q = new Queue(dir + "/db.sqlite");
    eq(await send(4, "a"), 409);
    eq(q.github.get(4), undefined);
    eq(await send(1, "a"), 204);
    eq(await send(1, "d"), 204);
    eq(q.awaitingClassification().length, 3);
    eq(q.receive(opened(1), true), false);
    eq(q.claim(), null);
    eq(q.outbox.pending().length, 0);
    eq(q.github.confirm(1, 1, "security"), "security");
    eq(q.classify(1, "normal"), false);
    eq(q.outbox.pending().length, 0);
    const current = {
      issue: 2,
      author: "User",
      state: "open",
      assigned: false,
      updatedAt: "2026-12-10T12:00:00Z",
    } as const;
    eq(q.classify(2, "normal"), false);
    eq(q.github.confirm(2, 1, "normal", current), "queued");
    eq(
      q.github.confirm(3, 1, "normal", {
        ...current,
        issue: 3,
        assigned: true,
      }),
      "assigned",
    );
    eq(q.get(3)?.hold, "assigned");
    eq(q.claim()?.issue, 2);
    eq(JSON.stringify(q.outbox.pending()).includes("private"), false);
  } finally {
    q.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

async function fixture(q: Queue) {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const handler = receiver(q, key, 7);
  const send = async (
    id: string,
    action: string,
    patch: object = {},
    meta: object = {},
  ) => {
    const issue = {
      number: 123,
      state: "open",
      updated_at: "2026-12-10T12:00:00Z",
      assignees: [],
      body: "fixture-content",
      ...patch,
    };
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        repository: { full_name: REPO },
        installation: { id: 7 },
        issue,
        action,
        ...meta,
      }),
    );
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes))
      .toHex();
    return handler(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        headers: {
          "x-github-event": "issues",
          "x-github-delivery": id,
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=" + sig,
        },
        body: bytes,
      }),
    );
  };
  return { send, handler };
}

Deno.test("署名付き状態変更・担当変更を保存し、対象外と不正形式を区別する", async () => {
  const q = new Queue();
  try {
    const { send } = await fixture(q);
    eq(
      (await send("not-repo", "opened", {}, {
        repository: { full_name: "elsewhere" },
      })).status,
      204,
    );
    eq((await send("pr", "opened", { pull_request: {} })).status, 204);
    eq(
      (await send("wrong", "assigned", { assignees: [{}] }, {
        installation: { id: 10 },
      })).status,
      403,
    );
    eq(
      (await send("bad-time", "opened", { updated_at: "invalid" })).status,
      400,
    );
    eq((await send("bad-list", "opened", { assignees: null })).status, 400);
    eq((await send("bad-state", "closed")).status, 400);
    eq((await send("ignored", "labeled")).status, 204);
    eq(q.github.list().length, 0);
    for (
      const [index, action] of [
        "opened",
        "assigned",
        "unassigned",
        "edited",
        "closed",
        "reopened",
        "transferred",
        "deleted",
      ].entries()
    ) {
      const id = "demo-" + index;
      const patch = {
        state: action === "closed" ? "closed" : "open",
        assignees: action === "assigned" ? [{}] : [],
        updated_at: "2026-12-10T12:00:0" + index + "Z",
      };
      eq((await send(id, action, patch)).status, 202);
      eq((await send(id, action, patch)).status, 204);
      eq(q.github.get(123)?.revision, index + 1);
      eq(q.github.get(123)?.action, action);
    }
    eq(
      q.github.confirm(123, 8, "normal", {
        issue: 123,
        state: "open",
        author: "User",
        assigned: false,
        updatedAt: "2026-12-10T12:00:08Z",
      }),
      "stale",
    );
    eq(q.get(123), undefined);
    eq(q.outbox.pending().length, 0);
    eq(JSON.stringify(q.github.list()).includes("fixture-content"), false);
  } finally {
    q.close();
  }
});

Deno.test("別接続の書込待ちで受信処理を止めず、解放後に同じ配信を一度だけ記録", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new DatabaseSync(path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { handler, send } = await fixture(q);
    peer.exec("BEGIN IMMEDIATE");
    const beforeProbe = performance.now();
    eq((await handler(new Request("http://localhost/readyz"))).status, 503);
    eq((await handler(new Request("http://localhost/healthz"))).status, 204);
    eq(performance.now() - beforeProbe < 1000, true);
    let released = false;
    timer = setTimeout(() => {
      peer.exec("ROLLBACK");
      released = true;
    }, 100);
    const started = performance.now();
    const first = send("duplicate", "opened");
    await new Promise((resolve) => setTimeout(resolve, 30));
    eq((await handler(new Request("http://localhost/healthz"))).status, 204);
    const second = send("duplicate", "opened");
    const responses = await Promise.all([first, second]);
    eq(responses.map((r) => r.status).sort().join(","), "202,204");
    eq(released, true);
    eq(performance.now() - started < 2000, true);
    eq(q.github.get(123)?.revision, 1);
    peer.exec("BEGIN EXCLUSIVE");
    const probe = performance.now();
    eq((await handler(new Request("http://localhost/readyz"))).status, 503);
    eq((await handler(new Request("http://localhost/healthz"))).status, 204);
    eq(performance.now() - probe < 1000, true);
    peer.exec("ROLLBACK");
    eq((await handler(new Request("http://localhost/readyz"))).status, 204);
  } finally {
    clearTimeout(timer);
    if (peer.isTransaction) peer.exec("ROLLBACK");
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("受信 DB が使えなければ受付成功を返さず、プロセス応答と受付準備を区別する", async () => {
  const q = new Queue();
  const { send, handler } = await fixture(q);
  const get = async (path: string) =>
    (await handler(new Request("http://localhost" + path))).status;
  eq(await get("/readyz"), 204);
  q.close();
  eq(await get("/healthz"), 204);
  eq(await get("/readyz"), 503);
  const res = await send("db-down", "opened");
  eq(res.status, 503);
  eq((await res.text()).length, 0);
});
Deno.test("配信 ID が同じで本文が違う場合は片方のみ保存し、再送と衝突を区別", async () => {
  const q = new Queue();
  try {
    const { send } = await fixture(q);
    const submit = (body: string) => send("shared", "opened", { body });
    const results = await Promise.all([submit("left"), submit("right")]);
    eq(results.map((r) => r.status).sort().join(","), "202,409");
    const winner = results[0].status === 202 ? "left" : "right";
    eq((await submit(winner)).status, 204);
    eq((await send("shared", "edited")).status, 409);
    eq(q.github.get(123)?.revision, 1);
    eq(
      (await send("fresh", "edited", { updated_at: "2026-12-10T12:00:01Z" }))
        .status,
      202,
    );
    eq(q.github.get(123)?.revision, 2);
  } finally {
    q.close();
  }
});
Deno.test("配信照合値の記録失敗で受付全体を戻し、旧記録には再送から照合値を推定しない", async () => {
  const db = new DatabaseSync(":memory:");
  const q = new Queue(db);
  try {
    const { send } = await fixture(q);
    db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON webhook_receipts
 BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
    eq((await send("first", "opened")).status, 503);
    eq(q.github.get(123), undefined);
    eq(db.prepare("SELECT count(*) AS n FROM deliveries").get()?.n, 0);
    db.exec("DROP TRIGGER unavailable");
    eq((await send("first", "opened")).status, 202);
    db.exec("INSERT INTO deliveries VALUES('old',123)");
    eq((await send("old", "opened", { number: 124 })).status, 409);
    eq((await send("old", "opened")).status, 204);
    eq(db.prepare("SELECT count(*) AS n FROM webhook_receipts").get()?.n, 1);
    eq(q.github.get(123)?.revision, 1);
  } finally {
    q.close();
  }
});
