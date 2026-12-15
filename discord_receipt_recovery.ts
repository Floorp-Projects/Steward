import { DatabaseSync } from "node:sqlite";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";
import { discordCheckpoint } from "./discord_checkpoint.ts";
import { reviewDiscord } from "./discord_snapshot.ts";
import { repeatedReviews, reviewKey } from "./outbox.ts";
import { clone } from "./discord_recovery.ts";

type Change = { receipt: string; error: null } | { withdrawn: 1 };
// Only inspect an independently anchored pair that already passed the full
// rendering, ownership, source and receipt checks. Never infer absence.
function plan(q: DatabaseSync, d: DatabaseSync) {
  const changes = new Map<number, Change>();
  const lookup = d.prepare(
    "SELECT receipt FROM discord_posts WHERE operation=?",
  );
  let receipts = 0;
  for (
    const row of q.prepare(
      `SELECT id,issue,event,payload,tries,generation,error FROM operations
 WHERE target='discord' AND receipt IS NULL AND tries>0 AND error IS NOT 'not sent'`,
    ).iterate()
  ) {
    const issue = Number(row.issue), id = Number(row.id);
    const saved = lookup.get("Floorp/discord/" + issue + "/" + id);
    if (
      typeof saved?.receipt !== "string" ||
      row.error !== "delivery uncertain" ||
      ![issue, id, row.tries].every((n) =>
        typeof n === "number" && Number.isSafeInteger(n) && n > 0
      ) ||
      typeof row.generation !== "number" ||
      !Number.isSafeInteger(row.generation) || row.generation < 0
    ) return null;
    changes.set(id, { receipt: saved.receipt, error: null });
    receipts++;
    const key = row.event === "result" && reviewKey(String(row.payload));
    if (key) {
      for (const later of repeatedReviews(q, issue, id, key)) {
        changes.set(later, { withdrawn: 1 });
      }
    }
  }
  return { changes, receipts };
}

function apply(path: string, changes: ReadonlyMap<number, Change>) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const count = () =>
      Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const before = count();
    const save = db.prepare(
      `UPDATE operations SET receipt=?,error=NULL WHERE id=? AND target='discord'
 AND receipt IS NULL AND tries>0 AND error='delivery uncertain'`,
    );
    const retire = db.prepare(
      `UPDATE operations SET withdrawn=1 WHERE id=? AND target='discord'
 AND event='result' AND withdrawn=0 AND receipt IS NULL AND (tries=0 OR error='not sent')`,
    );
    for (const [id, change] of changes) {
      const result = "receipt" in change
        ? save.run(change.receipt, id)
        : retire.run(id);
      if (result.changes !== 1) throw Error("Receipt target changed");
    }
    if (count() - before !== changes.size) {
      throw Error("Unexpected recovery write");
    }
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

export async function prepareDiscordReceipts(
  queue: Copy,
  delivery: Copy,
  directory: string,
  source: Copy,
  expected: string,
) {
  let partial: string | undefined;
  try {
    // Keep the inspected image and the clone source identical across awaits.
    queue = { ...queue };
    delivery = { ...delivery };
    source = { ...source };
    const state = await reviewDiscord(queue, delivery, source, expected);
    if (
      !state?.summary.checkpointVerified || !state.summary.registrationsVerified
    ) return null;
    const { unapplied, missingClaims, unconfirmed } = state.summary;
    if (!unapplied || missingClaims || unconfirmed) return null;
    const proposal = await inspectPair(queue, delivery, (q, d) => {
      const result = plan(q, d);
      if (!result || result.receipts !== unapplied) return null;
      const point = discordCheckpoint(
        q,
        d,
        source.digest,
        new Map(),
        result.changes,
      );
      return point.checkpoint === expected ? { ...result, point } : null;
    });
    if (!proposal) return null;
    const file = "receipts-" + crypto.randomUUID() + ".sqlite",
      path = directory + "/" + file;
    {
      using output = Deno.openSync(path, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      partial = path;
      clone(queue.path, output);
    }
    if (snapshotDigest(path) !== queue.digest) return null;
    apply(path, proposal.changes);
    const candidate = { path, digest: snapshotDigest(path) };
    const combined = queue.digest === delivery.digest;
    const after = await reviewDiscord(
      candidate,
      combined ? candidate : delivery,
      source,
      proposal.point.expectedCandidate,
    );
    if (
      !after || after.summary.unapplied || after.summary.missingClaims ||
      after.summary.unconfirmed ||
      snapshotDigest(queue.path) !== queue.digest ||
      snapshotDigest(delivery.path) !== delivery.digest
    ) return null;
    partial = undefined;
    return {
      file,
      digest: candidate.digest,
      combined,
      receipts: unapplied,
      withdrawn: proposal.changes.size - unapplied,
      candidateCheckpoint: after.actual,
      releaseAllowed: false as const,
    };
  } catch {
    return null;
  } finally {
    if (partial) {
      try {
        Deno.removeSync(partial);
      } catch { /* Never certify partial output. */ }
    }
  }
}

if (import.meta.main) {
  const [
    path,
    digest,
    delivery,
    hash,
    directory,
    inventory,
    inventoryHash,
    checkpoint,
  ] = Deno.args;
  const report = Deno.args.length === 8
    ? await prepareDiscordReceipts(
      { path, digest },
      { path: delivery, digest: hash },
      directory,
      { path: inventory, digest: inventoryHash },
      checkpoint,
    )
    : null;
  if (report) console.log(JSON.stringify(report));
  else {
    console.error("No verified receipt candidate. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
