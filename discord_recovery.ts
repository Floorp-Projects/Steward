import { DatabaseSync } from "node:sqlite";
import { type Copy, snapshotDigest, verified } from "./snapshot.ts";
import { reviewDiscord } from "./discord_snapshot.ts";
import {
  readDecision,
  recoverCommandDecisions,
} from "./discord_command_receipts.ts";

export function clone(source: string, output: Deno.FsFile) {
  using input = Deno.openSync(source, { read: true });
  const buffer = new Uint8Array(65536);
  for (let n = input.readSync(buffer); n !== null; n = input.readSync(buffer)) {
    let offset = 0;
    while (offset < n) {
      const written = output.writeSync(buffer.subarray(offset, n));
      if (!written) throw Error("Incomplete snapshot");
      offset += written;
    }
  }
  output.syncSync();
}

// Build a new operator-review copy only. Neither the detached input pair nor
// any running queue is initialized, migrated or opened for writes.
export async function prepareDiscordRecovery(
  queue: Copy,
  delivery: Copy,
  directory: string,
  source?: Copy,
  expected?: string,
) {
  let partial: string | undefined;
  try {
    // Keep the inspected image and the clone source identical across awaits.
    queue = { ...queue };
    delivery = { ...delivery };
    if (source) source = { ...source };
    const state = await reviewDiscord(queue, delivery, source, expected);
    if (!state?.summary.registrationsVerified) return null;
    const inbox = state.summary.inbox;
    if (
      !inbox || inbox.legacyReplies || !inbox.applying ||
      inbox.applying !== inbox.commands.recoverable
    ) return null;
    const file = "candidate-" + crypto.randomUUID() + ".sqlite";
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
    const q = new DatabaseSync(queue.path, { readOnly: true });
    let counts;
    try {
      if (!verified(q)) return null;
      const db = new DatabaseSync(path);
      try {
        counts = recoverCommandDecisions(
          db,
          (receipt) => readDecision(q, receipt),
        );
      } finally {
        db.close();
      }
    } finally {
      q.close();
    }
    if (counts.held || counts.accepted + counts.denied !== inbox.applying) {
      return null;
    }
    const candidate = { path, digest: snapshotDigest(path) };
    const combined = queue.digest === delivery.digest;
    const after = await reviewDiscord(
      combined ? candidate : queue,
      candidate,
      source,
    );
    if (!after || after.actual !== state.expectedCandidate) return null;
    const result = after.summary;
    if (
      !result?.inbox || result.inbox.applying !== 0 ||
      result.inbox.commands.verified !== inbox.commands.verified ||
      snapshotDigest(queue.path) !== queue.digest ||
      snapshotDigest(delivery.path) !== delivery.digest
    ) return null;
    partial = undefined;
    return {
      file,
      digest: candidate.digest,
      combined,
      ...counts,
      verifiedLegacyThreads: result.verifiedLegacyThreads,
      inputCheckpointVerified: state.summary.checkpointVerified,
      candidateCheckpoint: result.checkpoint,
      releaseAllowed: false as const,
    };
  } catch {
    return null;
  } finally {
    if (partial) {
      try {
        Deno.removeSync(partial);
      } catch { /* A failed run never certifies a file. */ }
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
    inventoryPath,
    inventoryHash,
    checkpoint,
  ] = Deno.args;
  const report = [5, 7, 8].includes(Deno.args.length)
    ? await prepareDiscordRecovery(
      { path, digest },
      {
        path: delivery,
        digest: hash,
      },
      directory,
      Deno.args.length >= 7
        ? { path: inventoryPath, digest: inventoryHash }
        : undefined,
      checkpoint,
    )
    : null;
  if (report) console.log(JSON.stringify(report));
  else {
    console.error("No verified recovery candidate. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
