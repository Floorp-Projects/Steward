import data from "./legacy.synthetic.json" with { type: "json" };
import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { DiscordInbox } from "./discord_inbox.ts";
import { control } from "./controls.ts";
import { snapshotDigest } from "./snapshot.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { prepareDiscordRecovery } from "./discord_recovery.ts";
function check(value: unknown): asserts value {
  if (!value) throw Error("Unverified Discord recovery");
}

for (
  const variant of [
    "shared",
    "split",
    "missing",
    "trigger",
    "digest",
    "inventory",
    "legacy-reply",
    "pre-registration",
  ]
) {
  Deno.test(
    "隔離コピーで確定した指示の結果だけを反映し入力と監査を保持 " + variant,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const dir = Deno.makeTempDirSync({ dir: ".test" });
      const queue = dir + "/queue",
        delivery = variant === "shared" ? queue : dir + "/delivery";
      try {
        const q = new Queue(queue), d = new DatabaseSync(delivery);
        try {
          const inbox = new DiscordInbox(d);
          check(inbox.delivery.threads.import(data.legacy, data.candidate).ok);
          if (variant === "legacy-reply") {
            const issue = data.legacy.threads[0].issue;
            check(inbox.delivery.threads.switchOwner(issue, "legacy", 0));
            const n = {
              messageId: "999",
              accountId: "11",
              guildId: "22",
              channelId: "88",
              generation: 1,
            };
            check(
              inbox.claim(n, issue) && inbox.begin(n) &&
                inbox.finish(n, "status"),
            );
            d.exec(
              "DROP INDEX discord_active_reply; ALTER TABLE discord_incoming DROP COLUMN reply_binding",
            );
          }
          for (const messageId of ["101", "102"]) {
            const n = {
              messageId,
              accountId: "11",
              guildId: "22",
              channelId: "77",
              generation: 3,
            };
            check(inbox.claim(n));
            const receipt = inbox.startCommand(n);
            check(receipt);
            if (variant === "missing" && messageId === "102") continue;
            const allow = messageId === "101";
            check(
              control(
                q,
                "supervised",
                { id: "discord/55", grants: allow ? ["emergency"] : [] },
                { action: "emergency" },
                receipt,
              ) === allow,
            );
          }
          if (variant === "pre-registration") {
            d.exec(
              "DROP TRIGGER record_handoff; DROP TABLE handoff_registrations",
            );
          }
          if (variant === "trigger") {
            d.exec(`CREATE TABLE side_effect(counter INTEGER);
        CREATE TRIGGER extra AFTER UPDATE ON discord_incoming BEGIN INSERT INTO side_effect VALUES(1);END;`);
          }
        } finally {
          d.close();
          q.close();
        }
        const before = snapshotDigest(queue),
          original = snapshotDigest(delivery);
        const count = () => Array.from(Deno.readDirSync(dir)).length;
        const manifest = dir + "/inventory.json";
        Deno.writeTextFileSync(
          manifest,
          JSON.stringify(
            variant === "inventory"
              ? { ...data.legacy, threads: data.legacy.threads.slice(1) }
              : data.legacy,
          ),
        );
        const inputs = count();
        const source = { path: manifest, digest: snapshotDigest(manifest) };
        const queueCopy = { path: queue, digest: before },
          deliveryCopy = { path: delivery, digest: original };
        const state = await inspectDiscord(queueCopy, deliveryCopy, source);
        if (variant === "pre-registration") {
          check(state?.checkpoint && !state.registrationsVerified);
        }
        if (variant === "shared" || variant === "split") {
          check(state?.checkpoint);
          check(
            await prepareDiscordRecovery(
              queueCopy,
              deliveryCopy,
              dir,
              source,
              "sha256:" + "f".repeat(64),
            ) === null,
          );
          check(count() === inputs);
        }
        const choice = {
          path: delivery,
          digest: variant === "digest" ? "sha256:" + "0".repeat(64) : original,
        };
        const attempt = prepareDiscordRecovery(
          queueCopy,
          choice,
          dir,
          source,
          state?.checkpoint ?? undefined,
        );
        if (variant === "split") Object.assign(choice, queueCopy);
        const result = await attempt;
        check(
          before === snapshotDigest(queue) &&
            original === snapshotDigest(delivery),
        );
        if (variant !== "shared" && variant !== "split") {
          check(result === null && count() === inputs);
          return;
        }
        check(
          result && result.verifiedLegacyThreads === 2 &&
            result.inputCheckpointVerified && result.candidateCheckpoint &&
            result.candidateCheckpoint !== state?.checkpoint &&
            !result.releaseAllowed &&
            result.combined === (variant === "shared") &&
            result.accepted === 1 && result.denied === 1 && result.held === 0,
        );
        const path = dir + "/" + result.file;
        const recovered = { path, digest: result.digest };
        if (variant === "shared") {
          const n = count();
          check(
            !await prepareDiscordRecovery(
              queueCopy,
              recovered,
              dir,
              source,
              result.candidateCheckpoint,
            ),
          );
          check(
            !await prepareDiscordRecovery(
              recovered,
              deliveryCopy,
              dir,
              source,
              state?.checkpoint ?? undefined,
            ),
          );
          check(count() === n);
        }
        check(
          (await inspectDiscord(
            result.combined ? recovered : queueCopy,
            recovered,
            source,
            result.candidateCheckpoint,
          ))?.checkpointVerified,
        );
        check(
          await inspectDiscord(
            result.combined ? recovered : queueCopy,
            recovered,
            source,
            state!.checkpoint!,
          ) === null,
        );
        check(snapshotDigest(path) === result.digest);
        const candidate = new DatabaseSync(path, { readOnly: true });
        try {
          const rows = candidate.prepare(
            "SELECT outcome FROM discord_incoming ORDER BY message",
          ).all();
          check(rows[0].outcome === "accepted" && rows[1].outcome === "denied");
          if (result.combined) {
            check(
              candidate.prepare("SELECT count(*) AS n FROM audit").get()?.n ===
                2,
            );
            check(
              candidate.prepare("SELECT mode FROM settings").get()?.mode ===
                "emergency",
            );
          }
        } finally {
          candidate.close();
        }
        check(
          await prepareDiscordRecovery(
            {
              path: result.combined ? path : queue,
              digest: result.combined ? result.digest : before,
            },
            { path, digest: result.digest },
            dir,
          ) === null,
        );
        check(count() === inputs + 1);
      } finally {
        for (const entry of Deno.readDirSync(dir)) {
          if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
        }
        Deno.removeSync(dir);
      }
    },
  );
}
