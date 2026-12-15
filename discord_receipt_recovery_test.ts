import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { DiscordFixture, target } from "./testing/services.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { discordDelivery } from "./discord_delivery.ts";
import { snapshotDigest } from "./snapshot.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { prepareDiscordReceipts } from "./discord_receipt_recovery.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected receipt recovery");
}
for (
  const variant of [
    "split",
    "shared",
    "withdrawn",
    "uncertain",
    "missing-claim",
    "pre-registration",
    "trigger",
    "review",
    "suppressed",
  ]
) {
  Deno.test(
    "投稿受領後のキュー停止から隔離コピーだけを復旧 " + variant,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const dir = Deno.makeTempDirSync({ dir: ".test" });
      const path = dir + "/queue",
        peer = variant === "shared" ? path : dir + "/delivery",
        inventory = dir + "/inventory";
      const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
      const remote = new DiscordFixture();
      const issue = target.issue;
      try {
        Deno.writeTextFileSync(inventory, JSON.stringify(data.legacy));
        const q = new Queue(path), db = new DatabaseSync(peer);
        try {
          const store = new DiscordDeliveryStore(db);
          check(store.threads.importInventory(data.legacy, data.candidate).ok);
          check(store.threads.switchOwner(issue, "legacy", 0));
          q.receive(opened(issue));
          if (variant === "review" || variant === "suppressed") {
            const local = new DatabaseSync(path);
            try {
              if (variant === "review") {
                const payload = JSON.stringify({
                  job: {
                    issue,
                    stage: "review",
                    attempt: 1,
                    sha: "a".repeat(40),
                    expected: "22/1",
                  },
                  detail: JSON.stringify({
                    stage: "review",
                    mode: "enforce",
                    sha: "a".repeat(40),
                    run: "22/1",
                    evidence: {
                      provenance: {
                        pr: 48,
                        context: "sha256:" + "b".repeat(64),
                        review: "review",
                        verification: "verified",
                      },
                    },
                  }),
                });
                local.prepare(
                  "UPDATE operations SET event='result',payload=? WHERE target='discord'",
                ).run(payload);
                local.exec(
                  "INSERT INTO operations(issue,target,event,payload) SELECT issue,target,event,payload FROM operations WHERE target='discord'",
                );
                local.prepare(
                  "INSERT INTO operations(issue,target,event,payload) VALUES(?,'discord','result',?)",
                )
                  .run(issue, payload.replace("verified", "new-verification"));
              } else {
                local.exec(
                  "UPDATE operations SET event='priority' WHERE target='discord'",
                );
              }
            } finally {
              local.close();
            }
          }
          remote.loseReply = variant === "uncertain";
          const adapter = discordDelivery(store, {
            canPublish: () => true,
            verifyReview: () => Promise.resolve(true),
            reviewed: () => target,
            request: (r) => remote.request(r),
          });
          await q.outbox.drainRoutes(
            () => ({
              ...adapter,
              async apply(key, op) {
                await adapter.apply(key, op);
                throw Error("interrupted before queue confirmation");
              },
            }),
            false,
            "discord",
          );
          check(q.outbox.pending("discord")[0].uncertain);
          check(remote.posts.length === (variant === "suppressed" ? 0 : 1));
          check(store.threads.switchOwner(issue, "steward", 1));
          if (variant === "pre-registration") {
            db.exec(
              "DROP TRIGGER record_handoff; DROP TABLE handoff_registrations",
            );
          }
        } finally {
          db.close();
          q.close();
        }
        if (variant === "missing-claim") {
          const edit = new DatabaseSync(path);
          try {
            edit.exec(
              `INSERT INTO operations(issue,target,event,payload,tries,error)
              SELECT issue,target,event,payload,1,'delivery uncertain' FROM operations WHERE target='discord'`,
            );
          } finally {
            edit.close();
          }
        }
        if (variant === "trigger" || variant === "withdrawn") {
          const edit = new DatabaseSync(path);
          try {
            edit.exec(
              variant === "trigger"
                ? "CREATE TABLE extra(n INTEGER);CREATE TRIGGER extra_write AFTER UPDATE OF receipt ON operations BEGIN INSERT INTO extra VALUES(1); END;"
                : "UPDATE operations SET withdrawn=1 WHERE target='discord'",
            );
          } finally {
            edit.close();
          }
        }
        const queue = copy(path),
          delivery = copy(peer),
          source = copy(inventory);
        const before = await inspectDiscord(queue, delivery, source);
        check(before?.checkpoint);
        if (variant === "pre-registration") {
          check(!before.registrationsVerified && before.unapplied === 1);
        }
        const count = () => Array.from(Deno.readDirSync(dir)).length;
        const files = count();
        check(
          !await prepareDiscordReceipts(
            queue,
            delivery,
            dir,
            source,
            "sha256:" + "0".repeat(64),
          ),
        );
        check(count() === files);
        const attempt = prepareDiscordReceipts(
          queue,
          delivery,
          dir,
          source,
          before.checkpoint,
        );
        const selected = { ...queue };
        if (variant === "split") {
          const alternate = dir + "/alternate";
          Deno.copyFileSync(path, alternate);
          const extra = new DatabaseSync(alternate);
          try {
            extra.exec("CREATE TABLE unrelated(id INTEGER)");
          } finally {
            extra.close();
          }
          Object.assign(queue, copy(alternate));
        }
        const result = await attempt;
        Object.assign(queue, selected);
        check(
          snapshotDigest(path) === queue.digest &&
            snapshotDigest(peer) === delivery.digest,
        );
        if (variant === "missing-claim") {
          check(before.unapplied === 1 && before.missingClaims === 1);
        }
        if (
          variant === "uncertain" || variant === "trigger" ||
          variant === "missing-claim" || variant === "pre-registration"
        ) {
          check(!result && count() === files);
          return;
        }
        check(
          result && result.receipts === 1 && !result.releaseAllowed &&
            result.combined === (path === peer),
        );
        check(result.withdrawn === (variant === "review" ? 1 : 0));
        const candidate = copy(dir + "/" + result.file),
          next = path === peer ? candidate : delivery;
        check(candidate.digest === result.digest);
        const after = await inspectDiscord(
          candidate,
          next,
          source,
          result.candidateCheckpoint,
        );
        check(
          after?.checkpointVerified && after.unapplied === 0 &&
            after.unconfirmed === 0,
        );
        check(
          !await prepareDiscordReceipts(
            candidate,
            next,
            dir,
            source,
            result.candidateCheckpoint,
          ),
        );
        if (variant === "shared") {
          const n = count();
          check(
            !await prepareDiscordReceipts(
              queue,
              candidate,
              dir,
              source,
              before.checkpoint,
            ),
          );
          check(
            !await inspectDiscord(
              candidate,
              queue,
              source,
              result.candidateCheckpoint,
            ),
          );
          check(count() === n);
        }
        if (variant === "split") {
          const saved = new DatabaseSync(candidate.path, { readOnly: true });
          try {
            check(
              !saved.prepare(
                "SELECT 1 FROM sqlite_schema WHERE name='unrelated'",
              ).get(),
            );
          } finally {
            saved.close();
          }
        }
        const reopened = new Queue(candidate.path);
        try {
          const pending = reopened.outbox.pending("discord");
          if (variant === "review") {
            check(
              pending.length === 1 && pending[0].tries === 0 &&
                pending[0].payload.includes("new-verification"),
            );
          } else check(!pending.length);
        } finally {
          reopened.close();
        }
        check(remote.posts.length === (variant === "suppressed" ? 0 : 1));
      } finally {
        for (const entry of Deno.readDirSync(dir)) {
          if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
        }
        Deno.removeSync(dir);
      }
    },
  );
}
