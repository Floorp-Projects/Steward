import { DatabaseSync } from "node:sqlite";
import { DiscordInbox } from "./discord_inbox.ts";
import { inspectDiscord, readInventoryFile } from "./discord_snapshot.ts";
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

function distinctCopies(inputs: Copy[]) {
  const paths = new Set<string>();
  for (const { path } of inputs) {
    const info = Deno.lstatSync(path);
    if (!info.isFile || (info.nlink !== null && info.nlink !== 1)) return false;
    const real = Deno.realPathSync(path);
    paths.add(Deno.build.os === "windows" ? real.toLowerCase() : real);
  }
  return paths.size === inputs.length;
}

// Inputs must be static, separately prepared copies. Distinct paths are
// necessary, but cannot establish the independence of their producers.
export async function prepareDiscordMigration(
  queue: Copy,
  source: Copy,
  legacy: Copy,
  candidate: Copy,
  directory: string,
) {
  let partial: string | undefined;
  try {
    const inputs = [queue, source, legacy, candidate];
    if (
      !distinctCopies(inputs) || !initialQueue(queue)
    ) return null;
    const original = readInventoryFile(source);
    const exported = readInventoryFile(legacy);
    const proposed = readInventoryFile(candidate);
    const counts = previewMigration(original, exported);
    if (!counts.ok || !previewMigration(exported, proposed).ok) return null;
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
    } finally {
      db.close();
    }
    const delivery = { path, digest: snapshotDigest(path) };
    const summary = await inspectDiscord(queue, delivery, source);
    if (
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
  ] = Deno.args;
  const result = Deno.args.length === 9
    ? await prepareDiscordMigration(
      { path: q, digest: qHash },
      { path: source, digest: sourceHash },
      { path: legacy, digest: legacyHash },
      { path: candidate, digest: candidateHash },
      directory,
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
