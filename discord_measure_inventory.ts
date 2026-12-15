import { createHash } from "node:crypto";
import { readInventoryFile } from "./discord_inventory_file.ts";
import { inventory } from "./legacy_migration.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { type Copy, snapshotDigest } from "./snapshot.ts";
import type { Measurements } from "./discord_measurements.ts";

type Item = {
  issue: number;
  id: string;
  role: keyof Measurements;
  inventory: string;
};
export type MeasurementSource = {
  maxBytes: number;
  timeoutMs: number;
  open: (
    item: Readonly<Item>,
    signal: AbortSignal,
  ) => Promise<Item & { size: number; stream: ReadableStream<Uint8Array> }>;
};

// The caller provides a separate immutable source for each role. No body,
// URL or path is derived from the alias or written to the migration ledger.
async function measure(
  item: Item,
  open: MeasurementSource["open"],
  remaining: number,
  signal: AbortSignal,
  until: number,
) {
  signal.throwIfAborted();
  const { size, stream, id, issue, role, inventory } = await open(
    Object.freeze(item),
    signal,
  );
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  let complete = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (
      id !== item.id || issue !== item.issue || role !== item.role ||
      inventory !== item.inventory || !Number.isSafeInteger(size) || size < 0 ||
      size > remaining
    ) {
      return null;
    }
    const hash = createHash("sha256");
    let seen = 0;
    while (!signal.aborted && performance.now() < until) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (signal.aborted || seen !== size) return null;
        complete = true;
        return { id, issue, size, digest: "sha256:" + hash.digest("hex") };
      }
      if (
        !(chunk.value instanceof Uint8Array) || !chunk.value.byteLength ||
        chunk.value.byteLength > size - seen
      ) return null;
      seen += chunk.value.byteLength;
      hash.update(chunk.value);
    }
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

export async function measureInventory(
  input: Copy,
  role: keyof Measurements,
  source: MeasurementSource,
  stop: AbortSignal,
) {
  const { open, maxBytes, timeoutMs } = source;
  if (
    !["source", "legacy", "candidate"].includes(role) ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
    timeoutMs > 2147483647 || typeof open !== "function"
  ) return null;
  const copy = { ...input };
  const until = performance.now() + timeoutMs;
  try {
    return await beforeDeadline(until, async (signal) => {
      const parsed = inventory(
        readInventoryFile(copy),
        role === "candidate" ? "candidate" : "legacy",
      );
      if (!parsed.ok) return null;
      let remaining = maxBytes;
      const entries = [];
      for (const [issue, row] of parsed.threads) {
        for (
          const id of [
            ...row.reports,
            ...row.requests.map((x) => x.id),
            ...row.replies.map((x) => x.id),
          ]
        ) {
          if (signal.aborted || performance.now() >= until) return null;
          const entry = await measure(
            { issue, id, role, inventory: copy.digest },
            open,
            remaining,
            signal,
            until,
          );
          if (!entry) return null;
          remaining -= entry.size;
          entries.push(entry);
        }
      }
      if (signal.aborted || snapshotDigest(copy.path) !== copy.digest) {
        return null;
      }
      return { version: 1, role, inventory: copy.digest, entries };
    }, stop);
  } catch {
    return null;
  }
}
