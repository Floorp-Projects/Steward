import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { DiscordFixture, target } from "./testing/services.ts";
import { discordDelivery } from "./discord_delivery.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { snapshotDigest } from "./snapshot.ts";
import { inspectDiscord } from "./discord_snapshot.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Discord recovery mismatch");
}
Deno.test("Discord 受領前後の別時点コピーから再送せず、古い台帳・別宛先・欠落を検出", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const queue = dir + "/queue", delivery = dir + "/delivery";
  const remote = new DiscordFixture();
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = (q = queue, d = delivery) => inspectDiscord(copy(q), copy(d));
  async function run(initial: boolean) {
    const q = new Queue(queue), db = new DatabaseSync(delivery);
    try {
      const store = new DiscordDeliveryStore(db);
      if (initial) {
        check(store.threads.import(data.legacy, data.candidate).ok);
        check(store.threads.switchOwner(target.issue, "legacy", 0));
        check(store.threads.complete(target.issue, "steward", 1, "reply-2"));
        q.receive(opened(target.issue));
      }
      remote.loseReply = initial;
      const adapter = discordDelivery(store, {
        reviewed: () => target,
        canPublish: () => true,
        request: (r) => remote.request(r),
      });
      await q.outbox.drainRoutes(() => adapter, false, "discord");
      if (initial) check(store.threads.switchOwner(target.issue, "steward", 1));
    } finally {
      db.close();
      q.close();
    }
  }
  try {
    await run(true);
    const lost = await inspect();
    check(
      lost?.unconfirmed === 1 && lost.pendingReplies === 1 &&
        lost.pendingRequests === 1 && lost.reports === 2 &&
        lost.threads === 2 && lost.steward === 0 && !lost.releaseAllowed,
    );
    Deno.copyFileSync(queue, dir + "/before");
    Deno.copyFileSync(delivery, dir + "/waiting");
    await run(false);
    check((await inspect())?.confirmed === 1);
    check((await inspect(dir + "/before"))?.unapplied === 1);
    check(await inspect(queue, dir + "/waiting") === null);
    for (
      const [file, sql] of [
        [delivery, "DELETE FROM inherited WHERE ref='report-2'"],
        [delivery, "UPDATE discord_routes SET channel='87'"],
        [delivery, "UPDATE discord_posts SET receipt='discord/44/101'"],
        [delivery, "DELETE FROM discord_post_sources"],
        [
          queue,
          "UPDATE operations SET payload=payload||' ' WHERE target='discord'",
        ],
        [queue, "DELETE FROM operations WHERE target='discord'"],
        [
          queue,
          "UPDATE operations SET tries=0, receipt=NULL WHERE target='discord'",
        ],
      ]
    ) {
      const tmp = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(file, tmp);
      const db = new DatabaseSync(tmp);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      check(
        await inspect(
          file === queue ? tmp : queue,
          file === delivery ? tmp : delivery,
        ) === null,
      );
    }
    const empty = dir + "/early";
    Deno.copyFileSync(delivery, empty);
    const early = new DatabaseSync(empty);
    try {
      early.exec(
        "DELETE FROM discord_post_sources; DELETE FROM discord_posts; DELETE FROM discord_routes",
      );
    } finally {
      early.close();
    }
    const missing = await inspect(dir + "/before", empty);
    check(missing?.missingClaims === 1 && !missing.releaseAllowed);
    check(await inspect(queue, empty) === null);
    const local = new DatabaseSync(queue);
    try {
      local.exec(
        "INSERT INTO operations(issue,target,event,payload) SELECT issue,target,'priority',payload FROM operations WHERE target='discord' LIMIT 1",
      );
    } finally {
      local.close();
    }
    await run(false);
    const counts = await inspect();
    check(
      counts?.suppressed === 1 && counts.confirmed === 1 &&
        counts.missingClaims === 0,
    );
    check(remote.posts.length === 1);
  } finally {
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
