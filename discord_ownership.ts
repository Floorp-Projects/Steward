import { reviewTransferContent } from "./discord_measurement_review.ts";
import { type Measurements, pinCopies } from "./discord_measurements.ts";
import type { MeasurementSource } from "./discord_measure_inventory.ts";
import {
  planTransfer,
  type ProgressEvidence,
  type Transfer,
} from "./discord_progress.ts";
import { distinctCopies, readInventoryFile } from "./discord_inventory_file.ts";
import { DatabaseSync } from "node:sqlite";
import { discordCheckpoint } from "./discord_checkpoint.ts";
import { clone } from "./discord_recovery.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { inventory } from "./legacy_migration.ts";
import { completeInherited, readHandoff } from "./legacy_store.ts";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";
type Owner = "legacy" | "steward";

// The existing owner_changed trigger advances the generation. Reject any
// unexpected write, including ignored updates or a missing generation change.
function apply(
  path: string,
  plan: Transfer,
  from: Owner,
) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const { issues, owner: to, completions } = plan;
    const byIssue = new Map<number, string[]>();
    for (const { issue, ref } of completions) {
      const refs = byIssue.get(issue) ?? [];
      refs.push(ref);
      byIssue.set(issue, refs);
    }
    const transfer = db.prepare(
      "UPDATE legacy SET owner=? WHERE issue=? AND owner=?",
    );
    for (const issue of issues) {
      const before = readHandoff(db, issue);
      const refs = byIssue.get(issue);
      if (
        !before || before.owner !== from ||
        !Number.isSafeInteger(before.generation + 1) ||
        (refs &&
          !completeInherited(db, issue, from, before.generation, refs)) ||
        transfer.run(to, issue, from).changes !== 1
      ) throw Error("Transfer conflict");
      const after = readHandoff(db, issue);
      if (after?.owner !== to || after.generation !== before.generation + 1) {
        throw Error("Transfer not recorded");
      }
    }
    if (
      db.prepare("SELECT total_changes() AS n").get()?.n !==
        issues.size * 2 + completions.length * 3
    ) throw Error("Unexpected writes");
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

export function readyForOwnership(
  state: Awaited<ReturnType<typeof inspectDiscord>>,
): state is NonNullable<typeof state> {
  if (
    !state?.checkpointVerified || !state.registrationsVerified ||
    !state.inbox ||
    state.inbox.applying || state.inbox.unresolved ||
    state.inbox.legacyReplies || state.inbox.staged ||
    state.missingClaims || state.unconfirmed || state.unapplied ||
    state.creations.pending ||
    state.inheritedBaseline
  ) return false;
  return true;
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
  evidence?: ProgressEvidence,
) {
  return await prepare(
    queue,
    delivery,
    directory,
    source,
    expected,
    from,
    evidence,
  );
}

type MeasurementReview = {
  archives?: Measurements;
  inventories: Measurements;
  records: Measurements;
  sources: Record<keyof Measurements, MeasurementSource>;
  signal: AbortSignal;
};

// The measured path always requires current paired progress and all three
// readers. A missing input must never downgrade it to the ledger-only path.
export async function prepareMeasuredOwnership(
  queue: Copy,
  delivery: Copy,
  directory: string,
  expected: string,
  from: Owner,
  evidence: ProgressEvidence,
  review: MeasurementReview,
) {
  try {
    if (!evidence || review.signal.aborted) return null;
    const { sources } = review;
    const pinned = {
      archives: review.archives && pinCopies(review.archives),
      inventories: pinCopies(review.inventories),
      records: pinCopies(review.records),
      sources: {
        source: { ...sources.source },
        legacy: { ...sources.legacy },
        candidate: { ...sources.candidate },
      },
      signal: review.signal,
    };
    return await prepare(
      queue,
      delivery,
      directory,
      pinned.inventories.source,
      expected,
      from,
      evidence,
      pinned,
    );
  } catch {
    return null;
  }
}

async function prepare(
  queue: Copy,
  delivery: Copy,
  directory: string,
  source: Copy,
  expected: string,
  from: Owner,
  evidence?: ProgressEvidence,
  review?: MeasurementReview,
) {
  let partial: string | undefined;
  try {
    if (from !== "legacy" && from !== "steward") return null;
    // Preserve the caller's file identities across asynchronous inspection.
    queue = { ...queue };
    delivery = { ...delivery };
    source = { ...source };
    if (evidence !== undefined) {
      evidence = {
        exported: { ...evidence.exported },
        reviewed: { ...evidence.reviewed },
      };
    }
    const inputs = evidence
      ? [source, evidence.exported, evidence.reviewed]
      : [];
    if (review) {
      inputs.push(
        review.inventories.legacy,
        review.inventories.candidate,
        ...Object.values(review.records),
        ...Object.values(review.archives ?? {}),
      );
    }
    const unchanged = () =>
      !review?.signal.aborted && distinctCopies(inputs) &&
      inputs.every((c) => snapshotDigest(c.path) === c.digest);
    if (!distinctCopies(inputs)) return null;
    const state = await inspectDiscord(queue, delivery, source, expected);
    if (!readyForOwnership(state)) return null;
    const original = inventory(readInventoryFile(source), "legacy");
    if (!original.ok || original.threads.size !== state.verifiedLegacyThreads) {
      return null;
    }
    const issues = new Set(original.threads.keys());
    const proposal = await inspectPair(queue, delivery, (q, d) => {
      const plan = planTransfer(d, issues, from, expected, evidence);
      return {
        plan,
        point: discordCheckpoint(
          q,
          d,
          source.digest,
          new Map(),
          undefined,
          plan,
        ),
      };
    });
    if (!proposal) return null;
    const { plan, point } = proposal;
    const { owner } = plan;
    if (
      !point || point.checkpoint !== expected ||
      point.expectedCandidate === expected
    ) return null;
    if (review) {
      const status = await reviewTransferContent(
        queue,
        delivery,
        expected,
        review.inventories,
        review.records,
        review.sources,
        review.signal,
      );
      if (!status?.transferContentVerified || !unchanged()) return null;
    }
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
    apply(path, plan, from);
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
      !unchanged() ||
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
      transferContentVerified: !!review,
      legacyProgressCompared: from === "legacy" && !!evidence,
      rollbackProgressCompared: from === "steward" && !!evidence,
      completedOnLegacy: plan.completions.length,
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
  const [
    q,
    qHash,
    d,
    dHash,
    directory,
    source,
    sHash,
    checkpoint,
    from,
    exported,
    exportHash,
    reviewed,
    reviewHash,
  ] = Deno.args;
  const result = [9, 13].includes(Deno.args.length) &&
      (from === "legacy" || from === "steward")
    ? await prepareDiscordOwnership(
      { path: q, digest: qHash },
      { path: d, digest: dHash },
      directory,
      { path: source, digest: sHash },
      checkpoint,
      from,
      Deno.args.length === 13
        ? {
          exported: { path: exported, digest: exportHash },
          reviewed: { path: reviewed, digest: reviewHash },
        }
        : undefined,
    )
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("No verified ownership candidate. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
