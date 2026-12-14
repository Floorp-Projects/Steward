import { receiver } from "./github.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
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
  ) => {
    const event = opened(n);
    const body = JSON.stringify({
      ...event,
      installation: { id: installation },
      issue: {
        ...event.issue,
        body: "private",
        assignees: n === 3 ? [{}] : [],
      },
    });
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
    eq(await send(1, "a"), 202);
    eq(await send(2, "b"), 202);
    eq(await send(3, "c"), 202);
    q.close();
    q = new Queue(dir + "/db.sqlite");
    eq(await send(1, "a"), 204);
    eq(await send(1, "d"), 204);
    eq(q.awaitingClassification().length, 3);
    eq(q.receive(opened(1), true), false);
    eq(q.claim(), null);
    eq(q.outbox.pending().length, 0);
    eq(q.classify(1, "security"), true);
    eq(q.classify(1, "normal"), false);
    eq(q.outbox.pending().length, 0);
    eq(q.classify(2, "normal"), true);
    eq(q.classify(3, "normal"), true);
    eq(q.get(3)?.hold, "assigned");
    eq(q.claim()?.issue, 2);
    eq(JSON.stringify(q.outbox.pending()).includes("private"), false);
  } finally {
    q.close();
    Deno.removeSync(dir, { recursive: true });
  }
});
