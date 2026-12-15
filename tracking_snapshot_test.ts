import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { trackingAdapter } from "./tracking.ts";
import { TrackingFixture } from "./testing/services.ts";
import { snapshotDigest } from "./snapshot.ts";
import { inspectTracking } from "./tracking_snapshot.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Tracking snapshot mismatch");
}
Deno.test("別時点の Jira・調査ページ台帳を検出し、受領不明とキュー未反映を分けて復元を保留", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const temp = () => Deno.makeTempFileSync({ dir: ".test" });
  const queue = temp(), ledger = temp(), early = temp(), late = temp();
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = (a = queue, b = ledger) => inspectTracking(copy(a), copy(b));
  const cloud = new TrackingFixture();
  async function run(mode: "lost" | "ack" | "done") {
    const q = new Queue(queue), l = new TrackingLedger(ledger);
    try {
      const adapter = trackingAdapter(l, cloud.options(q));
      cloud.lose = mode === "lost";
      if (mode !== "done") {
        const working = mode === "ack";
        q.outbox.reserve(
          88,
          working ? "claimed" : "opened",
          ["jira", "confluence"],
          JSON.stringify({
            job: {
              issue: 88,
              stage: working ? "working" : "queued",
              attempt: working ? 1 : 0,
            },
          }),
        );
      }
      await q.outbox.drainAsync(
        mode === "ack"
          ? {
            lookup: adapter.lookup,
            async apply(key, op) {
              await adapter.apply(key, op);
              throw Error("Queue acknowledgement interrupted");
            },
          }
          : adapter,
      );
    } finally {
      l.close();
      q.close();
    }
  }
  try {
    await run("lost");
    const first = await inspect();
    check(first?.uncertain === 2 && !first.releaseAllowed && !first.confirmed);
    Deno.copyFileSync(queue, early);
    Deno.copyFileSync(ledger, late);
    await run("done");
    await run("ack");
    const ack = await inspect();
    check(ack?.awaitingAck === 2 && ack.confirmed >= 2 && !ack.uncertain);
    await run("done");
    const result = await inspect();
    check(
      result && result.confirmed === cloud.writes.length && !result.uncertain &&
        !result.awaitingAck && !result.releaseAllowed,
    );
    check(!await inspect(early, ledger));
    check(!await inspect(queue, late));
    for (
      const [path, sql] of [
        [
          ledger,
          "INSERT INTO creation_hints VALUES('tracking_steps','missing','23')",
        ],
        [
          ledger,
          "INSERT OR REPLACE INTO creation_hints SELECT 'tracking_steps', operation,'9999' FROM tracking_steps ORDER BY serial LIMIT 1",
        ],
        [
          ledger,
          "INSERT OR REPLACE INTO creation_hints SELECT 'tracking_steps',operation,json_extract(result,'$.id') FROM tracking_steps WHERE json_type(intent,'$.prior')='object'",
        ],
        [queue, "UPDATE operations SET payload=payload||' '"],
        [queue, "UPDATE operations SET receipt='other'"],
        [
          queue,
          "UPDATE operations SET receipt=NULL,error='delivery uncertain' WHERE id=(SELECT min(serial.id) FROM operations serial WHERE target='jira')",
        ],
        [
          ledger,
          "UPDATE tracking_steps SET intent=json_set(intent,'$.peerId','42')",
        ],
        [
          ledger,
          "DELETE FROM tracking_steps WHERE serial=(SELECT max(serial) FROM tracking_steps)",
        ],
        [
          ledger,
          "UPDATE tracking_steps SET intent=json_remove(intent,'$.reservation')",
        ],
        [
          ledger,
          "UPDATE tracking_steps SET intent=json_set(intent,'$.prior.version',0) WHERE serial=(SELECT max(serial) FROM tracking_steps)",
        ],
      ]
    ) {
      Deno.copyFileSync(path, early);
      const db = new DatabaseSync(early);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      check(
        !await (path === queue
          ? inspect(early, ledger)
          : inspect(queue, early)),
      );
    }
    check((await inspect())?.confirmed === result.confirmed);
  } finally {
    for (const path of [queue, ledger, early, late]) Deno.removeSync(path);
  }
});
