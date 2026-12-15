import { DatabaseSync } from "node:sqlite";
import { discordCheckpoint } from "./discord_checkpoint.ts";
import { clone } from "./discord_recovery.ts";
import { inspectDiscord, readInventoryFile } from "./discord_snapshot.ts";
import { inventory } from "./legacy_migration.ts";
import { readHandoff } from "./legacy_store.ts";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";
type Owner = "legacy" | "steward";

// The existing owner_changed trigger advances the generation. Reject any
// unexpected write, including ignored updates or a missing generation change.
function apply(
  path: string,
  issues: ReadonlySet<number>,
  from: Owner,
  to: Owner,
) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const transfer = db.prepare(
      "UPDATE legacy SET owner=? WHERE issue=? AND owner=?",
    );
    for (const issue of issues) {
      const before = readHandoff(db, issue);
      if (
        !before || before.owner !== from ||
        !Number.isSafeInteger(before.generation + 1) ||
        transfer.run(to, issue, from).changes !== 1
      ) throw Error("Transfer conflict");
      const after = readHandoff(db, issue);
      if (after?.owner !== to || after.generation !== before.generation + 1) {
        throw Error("Transfer not recorded");
      }
    }
    if (
      db.prepare("SELECT total_changes() AS n").get()?.n !== issues.size * 2
    ) throw Error("Unexpected writes");
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

// Never modify the original pair or invoke transport. A successful local
// rehearsal does not imply the old or new publisher has actually stopped.
export async function prepareDiscordOwnership(
  queue: Copy,
  delivery: Copy,
  directory: string,
  source: Copy,
  expected: string,
  from: Owner,
) {
  let partial: string | undefined;
  try {
    if (from !== "legacy" && from !== "steward") return null;
    const state = await inspectDiscord(queue, delivery, source, expected);
    if (
      !state?.checkpointVerified || !state.registrationsVerified ||
      !state.inbox ||
      state.inbox.applying || state.inbox.unresolved ||
      state.inbox.legacyReplies || state.inbox.staged ||
      state.missingClaims || state.unconfirmed || state.unapplied ||
      state.creations.pending ||
      state.inheritedBaseline
    ) return null;
    const original = inventory(readInventoryFile(source), "legacy");
    if (!original.ok || original.threads.size !== state.verifiedLegacyThreads) {
      return null;
    }
    const issues = new Set(original.threads.keys());
    const owner = from === "legacy" ? "steward" : "legacy";
    const point = await inspectPair(
      queue,
      delivery,
      (q, d) =>
        discordCheckpoint(q, d, source.digest, new Map(), undefined, {
          issues,
          owner,
        }),
    );
    if (
      !point || point.checkpoint !== expected ||
      point.expectedCandidate === expected
    ) return null;
    const file = "ownership-" + crypto.randomUUID() + ".sqlite";
    const path = directory + "/" + file;
    {
      using output = Deno.openSync(path, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      partial = path;
      clone(delivery.path, output);
    }
    if (snapshotDigest(path) !== delivery.digest) return null;
    apply(path, issues, from, owner);
    const candidate = { path, digest: snapshotDigest(path) };
    const combined = queue.digest === delivery.digest;
    const after = await inspectDiscord(
      combined ? candidate : queue,
      candidate,
      source,
      point.expectedCandidate,
    );
    if (
      !after?.checkpointVerified || after.confirmed !== state.confirmed ||
      after.steward !==
        state.steward + (owner === "legacy" ? -issues.size : issues.size) ||
      snapshotDigest(queue.path) !== queue.digest ||
      snapshotDigest(delivery.path) !== delivery.digest
    ) return null;
    partial = undefined;
    return {
      file,
      digest: candidate.digest,
      combined,
      owner,
      transferred: issues.size,
      checkpoint: point.expectedCandidate,
      confirmed: after.confirmed,
      pendingUnsent: after.pendingUnsent,
      pendingReplies: after.pendingReplies,
      pendingRequests: after.pendingRequests,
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
  const [q, qHash, d, dHash, directory, source, sHash, checkpoint, from] =
    Deno.args;
  const result =
    Deno.args.length === 9 && (from === "legacy" || from === "steward")
      ? await prepareDiscordOwnership(
        { path: q, digest: qHash },
        { path: d, digest: dHash },
        directory,
        { path: source, digest: sHash },
        checkpoint,
        from,
      )
      : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("No verified ownership candidate. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
