import { DatabaseSync } from "node:sqlite";
import {
  measureInventory,
  type MeasurementSource,
} from "./discord_measure_inventory.ts";
import { distinctCopies, readInventoryFile } from "./discord_inventory_file.ts";
import { type Measurements, pinCopies } from "./discord_measurements.ts";
import { inventory } from "./legacy_migration.ts";
import {
  type Copy,
  inspectPair,
  snapshotDigest,
  verified,
} from "./snapshot.ts";
import { reviewTransferContent } from "./discord_measurement_review.ts";
import {
  prepareMeasuredOwnership,
  readyForOwnership,
} from "./discord_ownership.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import {
  matchesStoppedProgress,
  matchesUnsent,
  type ProgressEvidence,
} from "./discord_progress.ts";

type Role = keyof Measurements;
export type ArchiveReview = {
  queue: Copy;
  delivery: Copy;
  checkpoint: string;
  inventories: Measurements;
  records: Measurements;
  archives: Measurements;
  maxBytes: number;
  timeoutMs: number;
  signal: AbortSignal;
};
type Transfer = {
  directory: string;
  from: "legacy" | "steward";
  progress: ProgressEvidence;
};

function check(value: unknown): asserts value {
  if (!value) throw Error("Discord archive unverified");
}

// Read one immutable, independently exported database per role. A reference
// is only a bound query parameter, never a file name or remote location.
function reader(
  db: DatabaseSync,
  role: Role,
  copy: Copy,
  maxBytes: number,
  timeoutMs: number,
): MeasurementSource {
  check(verified(db));
  check(
    db.prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('archive_meta','archive_items','archive_chunks')",
    ).get()?.n === 3,
  );
  const headers = db.prepare(
    "SELECT version,role,inventory FROM archive_meta LIMIT 2",
  ).all();
  check(
    headers.length === 1 && headers[0].version === 1 &&
      headers[0].role === role && headers[0].inventory === copy.digest,
  );
  const manifest = inventory(
    readInventoryFile(copy),
    role === "candidate" ? "candidate" : "legacy",
  );
  check(manifest.ok);
  const expected = new Map<string, number>();
  for (const [issue, row] of manifest.threads) {
    for (const id of row.reports) expected.set(id, issue);
    for (const { id } of [...row.requests, ...row.replies]) {
      expected.set(id, issue);
    }
  }
  const sizes = new Map<string, number>();
  let remaining = maxBytes;
  for (
    const { issue, ref, size } of db.prepare(
      "SELECT issue,ref,size FROM archive_items",
    ).iterate()
  ) {
    check(
      typeof ref === "string" && expected.get(ref) === issue &&
        !sizes.has(ref) && typeof size === "number" &&
        Number.isSafeInteger(size) && size >= 0 && size <= remaining,
    );
    remaining -= size;
    sizes.set(ref, size);
  }
  check(sizes.size === expected.size);
  // Reject unreferenced and extra chunks, including rows after the declared
  // end. Ensure reads below can only materialize a bounded BLOB.
  check(
    !db.prepare(
      `SELECT 1 FROM archive_chunks c LEFT JOIN archive_items i ON c.ref=i.ref
 WHERE i.ref IS NULL OR typeof(c.body)!='blob' OR length(c.body) NOT BETWEEN 1 AND 65536
 OR typeof(c.position)!='integer' OR c.position<0 LIMIT 1`,
    ).get(),
  );
  const counts = new Map<string, number>();
  for (
    const row of db.prepare(
      `SELECT ref,count(*) AS n,count(DISTINCT position) AS positions,
 max(position) AS last,sum(length(body)) AS bytes FROM archive_chunks GROUP BY ref`,
    ).iterate()
  ) {
    check(
      typeof row.ref === "string" && sizes.get(row.ref) === row.bytes &&
        typeof row.n === "number" && row.n === row.positions &&
        row.last === row.n - 1,
    );
    counts.set(row.ref, row.n);
  }
  for (const [id, size] of sizes) check(size === 0 || counts.has(id));
  const chunk = db.prepare(
    "SELECT body FROM archive_chunks WHERE ref=? AND position=?",
  );
  return {
    maxBytes,
    timeoutMs,
    open(item, signal) {
      const { id, issue } = item;
      signal.throwIfAborted();
      const size = sizes.get(id);
      check(
        item.role === role && item.inventory === copy.digest &&
          expected.get(id) === issue && size !== undefined,
      );
      let position = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          signal.throwIfAborted();
          if (position === (counts.get(id) ?? 0)) {
            controller.close();
            return;
          }
          const bytes = chunk.get(id, position++)?.body;
          check(bytes instanceof Uint8Array);
          controller.enqueue(bytes);
        },
      });
      return Promise.resolve({
        role,
        inventory: copy.digest,
        id,
        issue,
        size,
        stream,
      });
    },
  };
}

type MeasurementPlan = {
  role: Role;
  inventory: Copy;
  archive: Copy;
  maxBytes: number;
  timeoutMs: number;
  signal: AbortSignal;
};

function limits(maxBytes: number, timeoutMs: number) {
  return Number.isSafeInteger(maxBytes) && maxBytes >= 0 &&
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 &&
    timeoutMs <= 2147483647;
}

// Keep role-specific inputs separate. Publish only a new measurement record,
// never the BLOBs, and never replace a previous operator-approved file.
export async function recordDiscordArchive(
  input: MeasurementPlan,
  directory: string,
) {
  let partial: string | undefined;
  try {
    const { role, maxBytes, timeoutMs, signal } = input;
    const copy = { ...input.inventory }, archive = { ...input.archive };
    const current = () =>
      !signal.aborted && distinctCopies([copy, archive]) &&
      snapshotDigest(archive.path) === archive.digest &&
      snapshotDigest(copy.path) === copy.digest;
    if (!limits(maxBytes, timeoutMs) || !current()) return null;
    const db = new DatabaseSync(archive.path, { readOnly: true });
    let result;
    try {
      result = await measureInventory(
        copy,
        role,
        reader(db, role, copy, maxBytes, timeoutMs),
        signal,
      );
    } finally {
      db.close();
    }
    if (!result || !current()) return null;
    const bytes = new TextEncoder().encode(JSON.stringify(result));
    const file = "measurement-" + crypto.randomUUID() + ".json";
    const path = directory + "/" + file;
    {
      using output = Deno.openSync(path, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      partial = path;
      let offset = 0;
      while (offset < bytes.length) {
        const n = output.writeSync(bytes.subarray(offset));
        check(n > 0);
        offset += n;
      }
      output.syncSync();
    }
    const digest = snapshotDigest(path);
    if (
      JSON.stringify(readInventoryFile({ path, digest })) !==
        JSON.stringify(result) || !current()
    ) return null;
    partial = undefined;
    return {
      file,
      digest,
      entries: result.entries.length,
      releaseAllowed: false as const,
    };
  } catch {
    return null;
  } finally {
    if (partial) {
      try {
        Deno.removeSync(partial);
      } catch { /* Unverified output is not a receipt. */ }
    }
  }
}

export async function reviewDiscordArchives(
  input: ArchiveReview,
  transfer?: Transfer,
) {
  const opened: DatabaseSync[] = [];
  try {
    const { maxBytes, timeoutMs, signal, checkpoint } = input;
    const queue = { ...input.queue }, delivery = { ...input.delivery };
    const inventories = pinCopies(input.inventories),
      records = pinCopies(input.records),
      archives = pinCopies(input.archives);
    const copies = [
      ...Object.values(inventories),
      ...Object.values(records),
      ...Object.values(archives),
    ];
    const current = () =>
      !signal.aborted && distinctCopies([...copies, queue]) &&
      distinctCopies([...copies, delivery]) &&
      Object.values(archives).every((c) => snapshotDigest(c.path) === c.digest);
    if (
      !limits(maxBytes, timeoutMs) || !current()
    ) return null;
    const source = (role: Role) => {
      const db = new DatabaseSync(archives[role].path, { readOnly: true });
      opened.push(db);
      return reader(db, role, inventories[role], maxBytes, timeoutMs);
    };
    const sources = {
      source: source("source"),
      legacy: source("legacy"),
      candidate: source("candidate"),
    };
    if (transfer) {
      return await prepareMeasuredOwnership(
        queue,
        delivery,
        transfer.directory,
        checkpoint,
        transfer.from,
        transfer.progress,
        { inventories, records, sources, signal, archives },
      );
    }
    const result = await reviewTransferContent(
      queue,
      delivery,
      checkpoint,
      inventories,
      records,
      sources,
      signal,
    );
    return result && current() ? result : null;
  } catch {
    return null;
  } finally {
    for (const db of opened) db.close();
  }
}
// Read-only, post-candidate review. Fresh progress must refer to this exact
// candidate; the initial archive review alone cannot detect late arrivals.
export async function confirmStoppedTransfer(
  input: ArchiveReview,
  from: "legacy" | "steward",
  progress: ProgressEvidence,
  reservations?: ProgressEvidence,
) {
  try {
    if (from !== "legacy" && from !== "steward") return null;
    const plan = {
      ...input,
      queue: { ...input.queue },
      delivery: { ...input.delivery },
      inventories: pinCopies(input.inventories),
      records: pinCopies(input.records),
      archives: pinCopies(input.archives),
    };
    const evidence = {
      exported: { ...progress.exported },
      reviewed: { ...progress.reviewed },
    };
    const unsent = reservations === undefined ? undefined : {
      exported: { ...reservations.exported },
      reviewed: { ...reservations.reviewed },
    };
    const files = [
      ...Object.values(unsent ?? {}),
      ...Object.values(plan.inventories),
      ...Object.values(plan.records),
      ...Object.values(plan.archives),
      ...Object.values(evidence),
    ];
    const { queue, delivery, checkpoint, signal } = plan;
    const unchanged = () =>
      !signal.aborted && distinctCopies([...files, queue]) &&
      distinctCopies([...files, delivery]) &&
      [...files, queue, delivery].every((c) =>
        snapshotDigest(c.path) === c.digest
      );
    if (!unchanged()) return null;
    const original = inventory(
      readInventoryFile(plan.inventories.source),
      "legacy",
    );
    if (!original.ok) return null;
    const state = await inspectDiscord(
      queue,
      delivery,
      plan.inventories.source,
      checkpoint,
    );
    if (
      !readyForOwnership(state) ||
      state.verifiedLegacyThreads !== original.threads.size
    ) return null;
    const matches = await inspectPair(
      queue,
      delivery,
      (q, db) =>
        (!unsent ||
          matchesUnsent(q, checkpoint, from, state.pendingUnsent, unsent)) &&
        matchesStoppedProgress(
          db,
          new Set(original.threads.keys()),
          from,
          checkpoint,
          evidence,
        ),
    );
    if (!matches || signal.aborted) return null;
    const content = await reviewDiscordArchives(plan);
    if (
      !content || !("initialMeasurementsVerified" in content) ||
      !content.transferContentVerified || !unchanged()
    ) return null;
    return {
      ...content,
      stoppedProgressVerified: true,
      pendingUnsent: state.pendingUnsent,
      confirmed: state.confirmed,
      withdrawnUnsent: state.withdrawnUnsent,
      unsentReviewRequired: state.pendingUnsent > 0 && !unsent,
      unsentRecordsCompared: !!unsent,
      owner: from === "legacy" ? "steward" : "legacy",
      pendingReplies: state.pendingReplies,
      pendingRequests: state.pendingRequests,
      releaseAllowed: false,
    };
  } catch {
    return null;
  }
}
