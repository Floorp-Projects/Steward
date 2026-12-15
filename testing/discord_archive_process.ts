import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import { Queue } from "../queue.ts";
import { snapshotDigest } from "../snapshot.ts";
import { syntheticArchives } from "./discord_archive.ts";
import { prepareDiscordMigration } from "../discord_migration.ts";
import fixture from "../legacy.synthetic.json" with { type: "json" };

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected archived transfer outcome");
}
export async function exerciseArchivedTransfer() {
  await transfer(false);
  await transfer(true);
}
async function transfer(withPending: boolean) {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  try {
    const output = dir + "/candidates";
    Deno.mkdirSync(output);
    const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
    const save = (name: string, value: unknown) => {
      const path = dir + "/" + name;
      Deno.writeTextFileSync(path, JSON.stringify(value));
      return copy(path);
    };
    const q = new Queue(dir + "/queue");
    try {
      if (withPending) {
        for (const t of fixture.legacy.threads) q.receive(opened(t.issue));
      }
    } finally {
      q.close();
    }
    const db = new DatabaseSync(dir + "/queue", { readOnly: true });
    let reservations;
    try {
      reservations = db.prepare(
        "SELECT id,generation,tries,'not-sent' AS status FROM operations WHERE target='discord' ORDER BY id",
      ).all();
      check(withPending ? reservations.length >= 2 : reservations.length === 0);
    } finally {
      db.close();
    }
    const queue = copy(dir + "/queue");
    const inventories = {
      source: save("independent", fixture.legacy),
      legacy: save("old", fixture.legacy),
      candidate: save("new", fixture.candidate),
    };
    const data = syntheticArchives(dir, inventories);
    const run = async (mode: string, input: object, fail = false) => {
      const spec = save("plan.json", input);
      const review = mode === "review" || mode === "confirm";
      const result = await new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=" + dir,
          ...review ? [] : ["--allow-write=" + output],
          "discord_archive_cli.ts",
          mode,
          spec.path,
          spec.digest,
          ...review ? [] : [output],
        ],
        stdin: "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).output();
      const out = new TextDecoder().decode(result.stdout);
      const err = new TextDecoder().decode(result.stderr);
      for (
        const marker of [
          dir,
          "report-",
          "request-",
          "reply-",
          "synthetic:",
          "bot-1",
          data.archives.legacy.digest,
        ]
      ) check(!(out + err).includes(marker));
      check(snapshotDigest(spec.path) === spec.digest);
      if (fail) {
        check(
          result.code === 1 && !out && err.includes("Keep delivery stopped"),
        );
        return null;
      }
      if (withPending && mode === "confirm" && !("unsent" in input)) {
        check(result.code === 2 && !err);
      } else check(result.success);
      const value = JSON.parse(out);
      check(value.releaseAllowed === false);
      if (mode === "measure") {
        check(
          value.entries === 7 &&
            /^measurement-[a-f0-9-]+\.json$/.test(value.file),
        );
      } else check(value.transferContentVerified);
      if (review) {
        check(
          value.reports === 2 && value.replies === 3 && value.requests === 2 &&
            !value.file,
        );
      }
      return value;
    };
    const produced = { ...data.records };
    for (const role of ["source", "legacy", "candidate"] as const) {
      const spec = {
        version: 1,
        role,
        inventory: inventories[role],
        archive: data.archives[role],
        maxBytes: data.maxBytes,
        timeoutMs: 5000,
      };
      await run("measure", { ...spec, maxBytes: spec.maxBytes - 1 }, true);
      await run("measure", {
        ...spec,
        role: role === "candidate" ? "source" : "candidate",
      }, true);
      const result = await run("measure", spec);
      const record = copy(output + "/" + result.file);
      check(
        record.digest === result.digest &&
          record.digest === data.records[role].digest,
      );
      produced[role] = record;
    }
    check([...Deno.readDirSync(output)].length === 3);
    const initial = await prepareDiscordMigration(
      queue,
      inventories.source,
      inventories.legacy,
      inventories.candidate,
      dir,
      produced,
    );
    check(initial);
    const plan = {
      version: 1,
      queue,
      delivery: copy(dir + "/" + initial.file),
      checkpoint: initial.checkpoint,
      inventories,
      ...data,
      records: produced,
      timeoutMs: 5000,
    };
    await run("review", plan);
    await run("review", { ...plan, extra: true }, true);
    await run("review", { ...plan, maxBytes: plan.maxBytes - 1 }, true);
    // Initial legacy ownership is not a rollback, even with a matching inventory.
    const untransferred = {
      checkpoint: plan.checkpoint,
      owner: "steward",
      inventory: fixture.legacy,
    };
    await run("confirm", {
      ...plan,
      from: "steward",
      progress: {
        exported: save("early-export", untransferred),
        reviewed: save("early-review", untransferred),
      },
    }, true);
    let count = 3;
    for (const from of ["legacy", "steward", "legacy"]) {
      const inventory = structuredClone(fixture.legacy);
      const resumed = count === 5;
      if (resumed) {
        inventory.threads[0].requests[0].state = "done";
        inventory.threads[0].replies[1].state = "handled";
      }
      const pendingReplies = resumed ? 1 : 2, pendingRequests = resumed ? 0 : 1;
      const progress = {
        checkpoint: plan.checkpoint,
        inventory,
        ...(from === "steward" ? { owner: from } : {}),
      };
      const evidence = {
        exported: save("progress", progress),
        reviewed: save("reviewed", progress),
      };
      await run(from, plan, true);
      await run(from, {
        ...plan,
        progress: evidence,
        archives: { ...data.archives, candidate: data.archives.source },
      }, true);
      check([...Deno.readDirSync(output)].length === count);
      const result = await run(from, { ...plan, progress: evidence });
      check(
        result.owner === (from === "legacy" ? "steward" : "legacy") &&
          result.pendingReplies === pendingReplies &&
          result.pendingRequests === pendingRequests &&
          result.completedOnLegacy === (resumed ? 2 : 0) &&
          result.confirmed === 0 &&
          /^ownership-[a-f0-9-]+\.sqlite$/.test(result.file),
      );
      check([...Deno.readDirSync(output)].length === ++count);
      check(snapshotDigest(plan.delivery.path) === plan.delivery.digest);
      plan.delivery = copy(output + "/" + result.file);
      check(plan.delivery.digest === result.digest);
      plan.checkpoint = result.checkpoint;
      await run("review", plan);
      // The old export was valid before the candidate, never after it.
      await run("confirm", { ...plan, from, progress: evidence }, true);
      const stopped = { ...progress, checkpoint: plan.checkpoint };
      const confirm = async (
        inventory: typeof fixture.legacy,
        fail: boolean,
      ) => {
        const fresh = { ...stopped, inventory };
        const progress = {
          exported: save("last-export", fresh),
          reviewed: save("last-review", fresh),
        };
        return await run("confirm", { ...plan, from, progress }, fail);
      };
      if (resumed) await confirm(fixture.legacy, true);
      const verified = await confirm(inventory, false);
      check(
        verified.unsentReviewRequired === withPending &&
          !verified.unsentRecordsCompared &&
          verified.pendingUnsent === reservations.length &&
          verified.stoppedProgressVerified && verified.owner === result.owner &&
          verified.pendingReplies === pendingReplies &&
          verified.pendingRequests === pendingRequests,
      );
      const pending = { from, checkpoint: plan.checkpoint, reservations };
      const exported = save("unsent-export", pending);
      const input = {
        ...plan,
        from,
        progress: {
          exported: copy(dir + "/last-export"),
          reviewed: copy(dir + "/last-review"),
        },
      };
      const compared = await run("confirm", {
        ...input,
        unsent: {
          exported,
          reviewed: save("unsent-review", {
            ...pending,
            reservations: [...reservations].reverse(),
          }),
        },
      });
      check(
        compared.unsentRecordsCompared && !compared.unsentReviewRequired &&
          compared.pendingUnsent === reservations.length,
      );
      if (count === 4) {
        await run("confirm", {
          ...input,
          unsent: { exported, reviewed: exported },
        }, true);
        if (withPending) {
          const repeated = {
            ...pending,
            reservations: [
              reservations[0],
              reservations[0],
              ...reservations.slice(2),
            ],
          };
          await run("confirm", {
            ...input,
            unsent: {
              exported: save("duplicate-export", repeated),
              reviewed: save("duplicate-review", repeated),
            },
          }, true);
        }
        const wrong = {
          ...pending,
          reservations: [
            { ...reservations[0], status: "sent" },
            ...reservations.slice(1),
          ],
        };
        await run("confirm", {
          ...input,
          unsent: { exported, reviewed: save("unsent-review", wrong) },
        }, true);
      }
      const late = structuredClone(inventory);
      late.threads[1].replies.push({ id: "reply-4", state: "pending" });
      await confirm(late, true);
      if (count === 4) {
        const attachment = structuredClone(fixture.legacy);
        attachment.threads[1].reports.push("report-3");
        await confirm(attachment, true);
        const request = structuredClone(fixture.legacy);
        request.threads[0].requests[0].state = "done";
        await confirm(request, true);
        const order = structuredClone(fixture.legacy);
        order.threads[0].replies.reverse();
        await confirm(order, true);
        const last = save("last-export", stopped);
        await run("confirm", {
          ...plan,
          from,
          progress: { exported: last, reviewed: last },
        }, true);
        const reviewed = save("last-review", stopped);
        await run("confirm", {
          ...plan,
          from,
          progress: { exported: last, reviewed },
          maxBytes: plan.maxBytes - 1,
        }, true);
      }
      check(
        [...Deno.readDirSync(output)].length === count &&
          snapshotDigest(plan.delivery.path) === plan.delivery.digest,
      );
    }
    for (
      const c of [
        queue,
        ...Object.values(inventories),
        ...Object.values(data.records),
        ...Object.values(data.archives),
      ]
    ) check(snapshotDigest(c.path) === c.digest);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}
if (import.meta.main) await exerciseArchivedTransfer();
