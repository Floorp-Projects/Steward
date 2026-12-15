import {
  type Measurements,
  pinCopies,
  recordMeasurements,
  sameMeasurements,
} from "./discord_measurements.ts";
import { DatabaseSync } from "node:sqlite";
import { DiscordInbox } from "./discord_inbox.ts";
import { distinctCopies, readInventoryFile } from "./discord_inventory_file.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { previewMigration } from "./legacy_migration.ts";
import { type Copy, snapshotDigest, verified } from "./snapshot.ts";

// First installation only. Never supersede an existing delivery history with
// a new, empty receipt ledger. Previously used queues need paired recovery.
function initialQueue(queue: Copy) {
  if (snapshotDigest(queue.path) !== queue.digest) return false;
  const db = new DatabaseSync(queue.path, { readOnly: true });
  try {
    return verified(db) &&
      db.prepare("PRAGMA user_version").get()?.user_version === 1 &&
      !db.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM discord_commands)
 OR EXISTS(SELECT 1 FROM discord_decisions)
 OR EXISTS(SELECT 1 FROM audit WHERE actor LIKE 'discord/%')
 OR EXISTS(SELECT 1 FROM operations WHERE target='discord' AND
 (tries<>0 OR error IS NOT NULL OR receipt IS NOT NULL OR event='reply'))
 OR EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN
 ('legacy','handoffs','discord_incoming','discord_posts','discord_creations'))`)
        .get();
  } finally {
    db.close();
  }
}

// Inputs must be static, separately prepared copies. Distinct paths are
// necessary, but cannot establish the independence of their producers.
export async function prepareDiscordMigration(
  queue: Copy,
  source: Copy,
  legacy: Copy,
  candidate: Copy,
  directory: string,
  measurements?: Measurements,
) {
  let partial: string | undefined;
  try {
    // Pin expected versions before yielding to any asynchronous inspection.
    queue = { ...queue };
    ({ source, legacy, candidate } = pinCopies({ source, legacy, candidate }));
    if (measurements !== undefined) measurements = pinCopies(measurements);
    const inputs = [queue, source, legacy, candidate];
    if (measurements !== undefined) {
      inputs.push(
        measurements.source,
        measurements.legacy,
        measurements.candidate,
      );
    }
    if (
      !distinctCopies(inputs) || !initialQueue(queue)
    ) return null;
    const original = readInventoryFile(source);
    const exported = readInventoryFile(legacy);
    const proposed = readInventoryFile(candidate);
    const counts = previewMigration(original, exported);
    if (!counts.ok || !previewMigration(exported, proposed).ok) return null;
    if (
      measurements &&
      !sameMeasurements(original, { source, legacy, candidate }, measurements)
    ) return null;
    const file = "migration-" + crypto.randomUUID() + ".sqlite";
    const path = directory + "/" + file;
    {
      using _output = Deno.openSync(path, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      partial = path;
    }
    const db = new DatabaseSync(path);
    try {
      const inbox = new DiscordInbox(db);
      const result = inbox.delivery.threads.importInventory(exported, proposed);
      if (!result.ok || result.inserted !== counts.threads) return null;
      if (measurements) {
        recordMeasurements(db, { source, legacy, candidate }, measurements);
      }
    } finally {
      db.close();
    }
    const delivery = { path, digest: snapshotDigest(path) };
    const summary = await inspectDiscord(queue, delivery, source);
    if (
      summary?.measurementRecordPresent !== (measurements !== undefined) ||
      !summary?.registrationsVerified || !summary.checkpoint ||
      !summary.inbox ||
      summary.verifiedLegacyThreads !== counts.threads ||
      summary.threads !== counts.threads ||
      summary.reports !== counts.reports ||
      summary.pendingReplies !== counts.pendingReplies ||
      summary.pendingRequests !== counts.pending || summary.steward ||
      summary.missingClaims ||
      summary.unconfirmed || summary.confirmed || !distinctCopies(inputs) ||
      inputs.some((c) => snapshotDigest(c.path) !== c.digest)
    ) return null;
    partial = undefined;
    return {
      file,
      digest: delivery.digest,
      checkpoint: summary.checkpoint,
      ...counts,
      measurementsCompared: measurements !== undefined,
      pendingUnsent: summary.pendingUnsent,
      releaseAllowed: false as const,
    };
  } catch {
    return null;
  } finally {
    if (partial) {
      try {
        Deno.removeSync(partial);
      } catch { /* Unreported files are never certified. */ }
    }
  }
}

if (import.meta.main) {
  const [
    q,
    qHash,
    source,
    sourceHash,
    legacy,
    legacyHash,
    candidate,
    candidateHash,
    directory,
    sourceFile,
    sourceDigest,
    legacyFile,
    legacyDigest,
    candidateFile,
    candidateDigest,
  ] = Deno.args;
  const result = [9, 15].includes(Deno.args.length)
    ? await prepareDiscordMigration(
      { path: q, digest: qHash },
      { path: source, digest: sourceHash },
      { path: legacy, digest: legacyHash },
      { path: candidate, digest: candidateHash },
      directory,
      Deno.args.length === 15
        ? {
          source: { path: sourceFile, digest: sourceDigest },
          legacy: { path: legacyFile, digest: legacyDigest },
          candidate: { path: candidateFile, digest: candidateDigest },
        }
        : undefined,
    )
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error(
      "No verified initial Discord inventory. Keep delivery stopped.",
    );
    Deno.exitCode = 1;
  }
}
