import { initializeReceiver } from "./receiver_store.ts";
import { DiscordRetryWindow } from "./discord_retry_window.ts";
import { control } from "./controls.ts";
import { DiscordInbox } from "./discord_inbox.ts";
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
        lost.dispatching === 0 && lost.lookupOnly === 1 &&
        lost.pendingUnsent === 0 && lost.withdrawnUnsent === 0 &&
        lost.inheritedCompleted === 1 && lost.inheritedBaseline === 0 &&
        lost.pendingRequests === 1 && lost.reports === 2 &&
        lost.threads === 2 && lost.steward === 0 && !lost.releaseAllowed,
    );
    Deno.copyFileSync(queue, dir + "/before");
    Deno.copyFileSync(delivery, dir + "/waiting");
    await run(false);
    check((await inspect())?.confirmed === 1);
    const manifest = dir + "/legacy.json";
    Deno.writeTextFileSync(manifest, JSON.stringify(data.legacy));
    const anchored = (d = delivery, anchor = copy(manifest)) =>
      inspectDiscord(copy(queue), copy(d), anchor);
    const approved = copy(manifest);
    const point = await anchored();
    check(point?.checkpoint && !point.checkpointVerified);
    const expected = point.checkpoint;
    const pinned = (q = queue, d = delivery, key = expected) =>
      inspectDiscord(copy(q), copy(d), approved, key);
    check((await pinned())?.checkpointVerified);
    check(point.gateway === null);
    const bound = dir + "/registered";
    Deno.copyFileSync(queue, bound);
    initializeReceiver(bound, 7, true);
    const registered = await inspectDiscord(
      copy(bound),
      copy(delivery),
      approved,
    );
    check(registered?.checkpoint && registered.checkpoint !== expected);
    check(
      (await pinned(bound, delivery, registered.checkpoint))
        ?.checkpointVerified,
    );
    check(!await pinned(bound));
    const other = new DatabaseSync(bound);
    try {
      other.exec("UPDATE receiver_identity SET installation=8");
      check(!await pinned(bound, delivery, registered.checkpoint));
      other.exec("UPDATE receiver_identity SET repo='other'");
      check(!await inspectDiscord(copy(bound), copy(delivery), approved));
      other.exec("DROP TABLE receiver_identity");
      check(!await pinned(bound, delivery, registered.checkpoint));
    } finally {
      other.close();
    }
    const paced = dir + "/paced";
    Deno.copyFileSync(delivery, paced);
    const gatewayDb = new DatabaseSync(paced);
    try {
      const retries = new DiscordRetryWindow(gatewayDb);
      const limits = { minMs: 10, maxMs: 100, attempts: 2, windowMs: 1000 };
      check(retries.claim(target.accountId, 1000, limits, 0).started === 1000);
      check(retries.disconnected(target.accountId, 1000, 1040) === 1050);
      check(retries.claim(target.accountId, 1050, limits, 0).started === 1050);
    } finally {
      gatewayDb.close();
    }
    const beforeGateway = snapshotDigest(paced);
    const history = await anchored(paced);
    check(
      history?.gateway?.retained === 2 && history.gateway.routeVerified &&
        history.gateway.notBefore === 2000 &&
        !history.releaseAllowed && history.checkpoint &&
        history.checkpoint !== expected &&
        snapshotDigest(paced) === beforeGateway &&
        await pinned(queue, paced) === null,
    );
    const saved = history.checkpoint;
    check((await pinned(queue, paced, saved))?.checkpointVerified);
    for (
      const [index, sql] of [
        "UPDATE discord_connect_attempts SET until_ms=started",
        "UPDATE discord_connect_attempts SET account='9999'",
        "UPDATE discord_connect_attempts SET started=1049 WHERE started=1050",
        "UPDATE discord_connect_attempts SET expires=started",
        "UPDATE discord_connect_attempts SET until_ms=2001 WHERE started=1050",
        "DELETE FROM discord_connect_attempts WHERE started=1000",
        "DROP TABLE discord_connect_attempts",
      ].entries()
    ) {
      const changed = dir + "/paced-" + index;
      Deno.copyFileSync(paced, changed);
      const bad = new DatabaseSync(changed);
      try {
        bad.exec(sql);
      } finally {
        bad.close();
      }
      const digest = snapshotDigest(changed);
      check(await pinned(queue, changed, saved) === null);
      if (index < 4) check(await anchored(changed) === null);
      check(snapshotDigest(changed) === digest);
    }
    const legacySchema = dir + "/pre-registration";
    Deno.copyFileSync(delivery, legacySchema);
    const older = new DatabaseSync(legacySchema);
    try {
      older.exec(
        "DROP TRIGGER record_handoff; DROP TABLE handoff_registrations",
      );
    } finally {
      older.close();
    }
    const detached = await anchored(legacySchema);
    check(
      detached?.verifiedLegacyThreads === 2 &&
        !detached.registrationsVerified && point.registrationsVerified,
    );
    check(await pinned(queue, legacySchema) === null);
    const changedQueue = dir + "/mode";
    Deno.copyFileSync(queue, changedQueue);
    const unrelated = new DatabaseSync(changedQueue);
    try {
      unrelated.exec(
        "CREATE TABLE synthetic_other_service(n INTEGER); INSERT INTO synthetic_other_service VALUES(1)",
      );
    } finally {
      unrelated.close();
    }
    check(snapshotDigest(changedQueue) !== snapshotDigest(queue));
    check((await pinned(changedQueue))?.checkpointVerified);
    const mode = new DatabaseSync(changedQueue);
    try {
      mode.exec(
        "UPDATE settings SET mode='emergency'; UPDATE settings SET mode='running'",
      );
    } finally {
      mode.close();
    }
    check(
      (await inspectDiscord(copy(changedQueue), copy(delivery), approved))
        ?.confirmed === 1,
    );
    check(await pinned(changedQueue) === null);
    check(await pinned(queue, delivery, "") === null);
    check(
      await inspectDiscord(
        copy(queue),
        copy(delivery),
        undefined,
        point.checkpoint,
      ) === null,
    );
    // Both earlier files are internally consistent and have the same inventory.
    check(
      (await inspectDiscord(
        copy(dir + "/before"),
        copy(dir + "/waiting"),
        approved,
      ))?.unconfirmed === 1,
    );
    check(await pinned(dir + "/before", dir + "/waiting") === null);
    for (
      const sql of [
        "UPDATE inherited SET pending=1 WHERE ref='reply-2'; DELETE FROM inherited_completions; UPDATE handoffs SET completed=0",
        "UPDATE inherited_completions SET generation=0 WHERE ref='reply-2'",
        "UPDATE handoffs SET generation=4 WHERE issue=900001",
        "UPDATE inherited SET pending=0 WHERE ref='request-1'; INSERT INTO inherited_completions VALUES('request-1',900001,2); UPDATE handoffs SET completed=2 WHERE issue=900001",
      ]
    ) {
      const stale = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(delivery, stale);
      const changed = new DatabaseSync(stale);
      try {
        changed.exec(sql);
      } finally {
        changed.close();
      }
      const alternate = await anchored(stale);
      check(alternate?.verifiedLegacyThreads === 2 && alternate.checkpoint);
      check(await pinned(queue, stale) === null);
      check(await pinned(queue, delivery, alternate.checkpoint) === null);
      check(
        (await pinned(queue, stale, alternate.checkpoint))?.checkpointVerified,
      );
    }
    const partial = dir + "/partial";
    Deno.copyFileSync(delivery, partial);
    const incomplete = new DatabaseSync(partial);
    try {
      incomplete.exec(
        "DELETE FROM legacy WHERE issue=900002; DELETE FROM handoffs WHERE issue=900002",
      );
    } finally {
      incomplete.close();
    }
    check(await inspect(queue, partial) === null);
    check(await anchored(partial) === null);
    // A detached copy predating registration receipts still needs an
    // independent inventory to detect loss of a whole thread.
    const preRegistration = new DatabaseSync(partial);
    try {
      preRegistration.exec(
        "DROP TRIGGER record_handoff; DROP TABLE handoff_registrations",
      );
    } finally {
      preRegistration.close();
    }
    check((await inspect(queue, partial))?.threads === 1);
    check(await anchored(partial) === null);
    check((await anchored())?.verifiedLegacyThreads === 2);
    check(lost.verifiedLegacyThreads === null);
    for (
      const altered of [
        { ...data.legacy, account: "bot-2" },
        { ...data.legacy, threads: data.legacy.threads.slice(0, 1) },
        { ...data.legacy, delivery: "unknown" },
        {
          ...data.legacy,
          threads: data.legacy.threads.map((t) => ({
            ...t,
            replies: [...t.replies].reverse(),
          })),
        },
      ]
    ) {
      Deno.writeTextFileSync(manifest, JSON.stringify(altered));
      check(await anchored() === null);
    }
    Deno.writeTextFileSync(manifest, JSON.stringify(data.legacy) + " ");
    check(await anchored(delivery, approved) === null);
    check((await inspect(dir + "/before"))?.unapplied === 1);
    check(await inspect(queue, dir + "/waiting") === null);
    for (
      const [file, sql] of [
        [delivery, "DELETE FROM inherited WHERE ref='report-2'"],
        [delivery, "UPDATE inherited SET pending=1 WHERE ref='reply-2'"],
        [delivery, "UPDATE inherited SET pending=0 WHERE ref='request-1'"],
        [delivery, "DELETE FROM inherited_completions"],
        [
          delivery,
          "INSERT INTO inherited_completions VALUES('reply-4',900099,1)",
        ],
        [delivery, "DROP TABLE inherited_completions"],
        [delivery, "DROP TABLE handoff_registrations"],
        [delivery, "DROP TRIGGER record_handoff"],
        [delivery, "DELETE FROM handoff_registrations WHERE issue=900002"],
        [delivery, "UPDATE discord_routes SET channel='87'"],
        [delivery, "UPDATE discord_posts SET receipt='discord/44/101'"],
        [delivery, "DELETE FROM discord_post_sources"],
        [queue, "UPDATE operations SET tries=-1 WHERE target='discord'"],
        [queue, "UPDATE operations SET generation=-1 WHERE target='discord'"],
        [queue, "UPDATE operations SET withdrawn=2 WHERE target='discord'"],
        [
          queue,
          "UPDATE operations SET error='delivery uncertain' WHERE target='discord'",
        ],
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
    const oldPath = dir + "/old";
    Deno.copyFileSync(delivery, oldPath);
    const prior = new DatabaseSync(oldPath);
    try {
      prior.exec(
        "DROP TABLE inherited_completions; ALTER TABLE handoffs DROP COLUMN completed",
      );
    } finally {
      prior.close();
    }
    const oldDigest = snapshotDigest(oldPath);
    check(await inspect(queue, oldPath) === null);
    check(snapshotDigest(oldPath) === oldDigest);
    const upgraded = new DatabaseSync(oldPath);
    try {
      new DiscordDeliveryStore(upgraded);
    } finally {
      upgraded.close();
    }
    const baseline = await inspect(queue, oldPath);
    check(
      baseline?.inheritedBaseline === 1 && baseline.inheritedCompleted === 0 &&
        baseline.pendingReplies === 1 && baseline.confirmed === 1 &&
        !baseline.releaseAllowed,
    );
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
    const pending = await inspect();
    const withdrawn = dir + "/withdrawn";
    Deno.copyFileSync(queue, withdrawn);
    const copyDb = new DatabaseSync(withdrawn);
    try {
      copyDb.exec(
        "UPDATE operations SET withdrawn=1 WHERE target='discord' AND tries=0",
      );
      const retired = await inspect(withdrawn);
      check(retired?.withdrawnUnsent === 1 && retired.pendingUnsent === 0);
      copyDb.exec(
        "UPDATE operations SET error='delivery uncertain' WHERE target='discord' AND tries=0",
      );
      check(await inspect(withdrawn) === null);
    } finally {
      copyDb.close();
    }
    check(
      pending?.pendingUnsent === 1 && pending.lookupOnly === 0 &&
        pending.dispatching === 0,
    );
    await run(false);
    const counts = await inspect();
    check(
      counts?.suppressed === 1 && counts.confirmed === 1 &&
        counts.missingClaims === 0,
    );
    const db = new DatabaseSync(delivery);
    const n = {
      messageId: "777",
      accountId: target.accountId,
      guildId: target.guildId,
      channelId: target.threadId,
      generation: 3,
    };
    const reply = { ...n, kind: "status" };
    const payload = JSON.stringify({ job: { issue: target.issue }, reply });
    try {
      const inbox = new DiscordInbox(db);
      check(inbox.delivery.threads.switchOwner(target.issue, "legacy", 2));
      check(inbox.claim(n, target.issue) && inbox.begin(n));
      check(inbox.finish(n, "status", [], { issue: target.issue, payload }));
      const silent = { ...n, messageId: "779" };
      check(inbox.claim(silent, target.issue) && inbox.begin(silent));
      check(inbox.finish(silent, "status"));
      const interrupted = { ...n, messageId: "778" };
      check(inbox.claim(interrupted, target.issue) && inbox.begin(interrupted));
    } finally {
      db.close();
    }
    const state = await inspect();
    check(
      state?.inbox?.applying === 1 && state.inbox.staged === 1 &&
        state.inbox.reserved === 0,
    );
    const staleQueue = dir + "/no-reservation";
    Deno.copyFileSync(queue, staleQueue);
    const q = new Queue(queue);
    try {
      q.outbox.reserveReply(target.issue, n.messageId, payload);
    } finally {
      q.close();
    }
    check((await inspect())?.inbox?.reserved === 1);
    const flushed = new DatabaseSync(delivery);
    const reopened = new Queue(queue);
    try {
      new DiscordInbox(flushed).flushReplies(reopened);
    } finally {
      reopened.close();
      flushed.close();
    }
    check((await inspect())?.inbox?.staged === 0);
    check(await inspect(staleQueue) === null);
    const oldInbox = dir + "/old-inbox";
    Deno.copyFileSync(delivery, oldInbox);
    const legacyDb = new DatabaseSync(oldInbox);
    try {
      legacyDb.exec(
        "DROP INDEX discord_active_reply; ALTER TABLE discord_incoming DROP COLUMN reply_binding",
      );
    } finally {
      legacyDb.close();
    }
    check((await inspect(queue, oldInbox))?.inbox?.legacyReplies === 2);
    const migrated = new DatabaseSync(oldInbox);
    try {
      const inbox = new DiscordInbox(migrated);
      check(!inbox.delivery.currentReply(target.issue, payload));
      check(inbox.outcome(n) === "status");
    } finally {
      migrated.close();
    }
    check((await inspect(queue, oldInbox))?.inbox?.legacyReplies === 2);
    check((await inspect())?.inbox?.legacyReplies === 0);
    for (
      const sql of [
        "UPDATE operations SET payload=json_set(payload,'$.reply.answer','changed') WHERE event='reply'",
        "UPDATE operations SET payload=json_set(payload,'$.reply.messageId','779') WHERE event='reply'",
      ]
    ) {
      const tmp = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(queue, tmp);
      const peer = new DatabaseSync(tmp);
      try {
        peer.exec(sql);
      } finally {
        peer.close();
      }
      check(await inspect(tmp) === null);
    }
    const mismatch = new DatabaseSync(delivery);
    try {
      mismatch.exec(
        "UPDATE discord_incoming SET channel='77' WHERE message='777'",
      );
    } finally {
      mismatch.close();
    }
    check(await inspect() === null);
    check(remote.posts.length === 1);
  } finally {
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
Deno.test("命令の復旧コピーは受領前後を区別し、別世代・監査差し替え・消費記録欠落を拒否", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const queue = dir + "/queue", delivery = dir + "/delivery";
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = (q = queue, d = delivery) => inspectDiscord(copy(q), copy(d));
  const n = {
    messageId: "543",
    accountId: target.accountId,
    guildId: target.guildId,
    channelId: target.threadId,
    generation: 1,
  };
  try {
    const q = new Queue(queue), db = new DatabaseSync(delivery);
    try {
      const inbox = new DiscordInbox(db);
      check(inbox.delivery.threads.import(data.legacy, data.candidate).ok);
      check(inbox.delivery.threads.switchOwner(target.issue, "legacy", 0));
      check(q.receive(opened(target.issue)) && inbox.claim(n, target.issue));
      const receipt = inbox.startCommand(n, target.issue);
      if (!receipt) throw Error("Missing receipt");
      check(
        control(
          q,
          "supervised",
          { id: "discord/55", grants: ["pause"] },
          { action: "pause" },
          receipt,
        ),
      );
    } finally {
      db.close();
      q.close();
    }
    const state = await inspect();
    check(
      state?.inbox?.commands.verified === 1 &&
        state.inbox.commands.recoverable === 1 && state.inbox.applying === 1,
    );
    for (
      const sql of [
        "UPDATE handoffs SET generation=3 WHERE issue=900001",
        "DELETE FROM handoffs WHERE issue=900001; DELETE FROM inherited WHERE issue=900001; DELETE FROM legacy WHERE issue=900001",
        "INSERT INTO discord_routes VALUES(900001,'11','22','33','88')",
      ]
    ) {
      const path = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(delivery, path);
      const stale = new DatabaseSync(path);
      try {
        stale.exec(sql);
      } finally {
        stale.close();
      }
      check(await inspect(queue, path) === null);
      const peer = new Queue(queue), local = new DatabaseSync(path);
      try {
        check(new DiscordInbox(local).recoverDecisions(peer).held === 1);
        check(
          local.prepare("SELECT outcome FROM discord_incoming").get()
            ?.outcome === "applying",
        );
      } finally {
        local.close();
        peer.close();
      }
    }
    const reopened = new Queue(queue), other = new DatabaseSync(delivery);
    try {
      check(new DiscordInbox(other).recoverDecisions(reopened).accepted === 1);
    } finally {
      other.close();
      reopened.close();
    }
    check((await inspect())?.inbox?.commands.recoverable === 0);
    const returned = new DatabaseSync(delivery);
    try {
      check(
        new DiscordInbox(returned).delivery.threads.switchOwner(
          target.issue,
          "steward",
          1,
        ),
      );
    } finally {
      returned.close();
    }
    check((await inspect())?.inbox?.commands.verified === 1);
    for (
      const [file, sql] of [
        [queue, "DELETE FROM discord_commands"],
        [queue, "UPDATE audit SET actor='discord/56' WHERE actor='discord/55'"],
        [queue, "DELETE FROM discord_decisions"],
        [delivery, "UPDATE discord_incoming SET generation=2"],
        [delivery, "UPDATE discord_incoming SET outcome='unknown'"],
        [
          delivery,
          "UPDATE legacy SET owner='legacy' WHERE issue=900001; UPDATE handoffs SET generation=0 WHERE issue=900001",
        ],
        [delivery, "UPDATE discord_incoming SET outcome='denied'"],
        [delivery, "DELETE FROM discord_attempts"],
      ]
    ) {
      const tmp = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(file, tmp);
      const changed = new DatabaseSync(tmp);
      try {
        changed.exec(sql);
      } finally {
        changed.close();
      }
      check(
        await inspect(
          file === queue ? tmp : queue,
          file === delivery ? tmp : delivery,
        ) === null,
      );
    }
  } finally {
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
