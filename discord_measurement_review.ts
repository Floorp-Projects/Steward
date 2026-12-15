import {
  measureInventory,
  type MeasurementSource,
} from "./discord_measure_inventory.ts";
import { distinctCopies, readInventoryFile } from "./discord_inventory_file.ts";
import {
  measurementAnchor,
  measurementBinding,
  type Measurements,
  pinCopies,
  sameMeasurements,
} from "./discord_measurements.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { previewMigration } from "./legacy_migration.ts";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";

// Check the exact initial six files against a later stopped pair. This
// does not remeasure current content or attest to the providers' independence.
export async function reviewMeasurements(
  queue: Copy,
  delivery: Copy,
  checkpoint: string,
  inputs: Measurements,
  records: Measurements,
) {
  try {
    if (
      typeof checkpoint !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(checkpoint)
    ) return null;
    queue = { ...queue };
    delivery = { ...delivery };
    inputs = pinCopies(inputs);
    records = pinCopies(records);
    const files = [
      inputs.source,
      inputs.legacy,
      inputs.candidate,
      records.source,
      records.legacy,
      records.candidate,
    ];
    if (!distinctCopies(files)) return null;
    const state = await inspectDiscord(
      queue,
      delivery,
      inputs.source,
      checkpoint,
    );
    if (
      !state?.measurementRecordPresent || !state.checkpointVerified ||
      !state.registrationsVerified
    ) return null;
    const source = readInventoryFile(inputs.source);
    const counts = previewMigration(source, readInventoryFile(inputs.legacy));
    if (
      !counts.ok ||
      !previewMigration(source, readInventoryFile(inputs.candidate)).ok ||
      !sameMeasurements(source, inputs, records)
    ) return null;
    const matches = await inspectPair(
      queue,
      delivery,
      (_, d) =>
        measurementAnchor(d, inputs.source.digest)?.[1] ===
          measurementBinding(inputs, records),
    );
    if (
      !matches || !distinctCopies(files) ||
      files.some((f) => snapshotDigest(f.path) !== f.digest)
    ) return null;
    return {
      initialMeasurementsVerified: true,
      reports: counts.reports,
      requests: counts.requests,
      replies: counts.replies,
      releaseAllowed: false,
    };
  } catch {
    return null;
  }
}
// Re-read only the original candidate references. A successful check does
// not establish that no new attachments or replies have appeared.
export async function reviewCandidateContent(
  queue: Copy,
  delivery: Copy,
  checkpoint: string,
  inputs: Measurements,
  records: Measurements,
  source: MeasurementSource,
  signal: AbortSignal,
) {
  const verified = await reviewContent(
    queue,
    delivery,
    checkpoint,
    inputs,
    records,
    [["candidate", source]],
    signal,
  );
  return verified && { ...verified, candidateContentVerified: true };
}

// Recheck the rollback destination as well as the proposed destination.
// No ownership transition or delivery is authorized by this read.
export async function reviewTransferContent(
  queue: Copy,
  delivery: Copy,
  checkpoint: string,
  inputs: Measurements,
  records: Measurements,
  sources: Record<keyof Measurements, MeasurementSource>,
  signal: AbortSignal,
) {
  try {
    const verified = await reviewContent(
      queue,
      delivery,
      checkpoint,
      inputs,
      records,
      [
        ["source", sources.source],
        ["legacy", sources.legacy],
        ["candidate", sources.candidate],
      ],
      signal,
    );
    return verified && { ...verified, transferContentVerified: true };
  } catch {
    return null;
  }
}

async function reviewContent(
  queue: Copy,
  delivery: Copy,
  checkpoint: string,
  inputs: Measurements,
  records: Measurements,
  sources: [keyof Measurements, MeasurementSource][],
  signal: AbortSignal,
) {
  try {
    const q = { ...queue },
      d = { ...delivery },
      inventories = pinCopies(inputs),
      proof = pinCopies(records),
      readers = sources.map(([role, source]) => ({
        role,
        reader: { ...source },
      }));
    const review = () =>
      reviewMeasurements(q, d, checkpoint, inventories, proof);
    if (signal.aborted || !await review()) return null;
    for (const { role, reader } of readers) {
      const current = await measureInventory(
        inventories[role],
        role,
        reader,
        signal,
      );
      if (!current || signal.aborted) return null;
      // reviewMeasurements verifies the exact pinned record format and its
      // correspondence with both other sources before and after this read.
      const initial = readInventoryFile(proof[role]) as typeof current;
      const expected = new Map(initial.entries.map((e) => [e.id, e]));
      if (
        expected.size !== current.entries.length ||
        !current.entries.every((e) => {
          const prior = expected.get(e.id);
          return prior?.issue === e.issue && prior.size === e.size &&
            prior.digest === e.digest;
        })
      ) return null;
    }
    const result = await review();
    if (!result || signal.aborted) return null;
    return result;
  } catch {
    return null;
  }
}
if (import.meta.main) {
  const file = (index: number) => ({
    path: Deno.args[index],
    digest: Deno.args[index + 1],
  });
  const set = (i: number) => ({
    source: file(i),
    legacy: file(i + 2),
    candidate: file(i + 4),
  });
  const result = Deno.args.length === 17
    ? await reviewMeasurements(file(0), file(2), Deno.args[4], set(5), set(11))
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Initial measurements unverified.");
    Deno.exitCode = 1;
  }
}
