import { readInventoryFile } from "./discord_inventory_file.ts";
import { inventory } from "./legacy_migration.ts";
import type { Copy } from "./snapshot.ts";

export type Measurements = { source: Copy; legacy: Copy; candidate: Copy };

function shape(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k));
}

// Compare attestations about bytes, never accept bodies or file locations.
// The v2 inventory separately fixes owner, request state and reply order.
export function sameMeasurements(
  original: unknown,
  inventories: Measurements,
  records: Measurements,
) {
  const expected = inventory(original, "legacy");
  if (!expected.ok) return false;
  const refs = new Map<string, number>();
  for (const [issue, row] of expected.threads) {
    for (const id of row.reports) refs.set(id, issue);
    for (const item of [...row.requests, ...row.replies]) {
      refs.set(item.id, issue);
    }
  }
  const baseline = new Map<string, { size: number; digest: string }>();
  for (const role of ["source", "legacy", "candidate"] as const) {
    const record = readInventoryFile(records[role]);
    if (
      !shape(record, ["version", "role", "inventory", "entries"]) ||
      record.version !== 1 ||
      record.role !== role || record.inventory !== inventories[role].digest ||
      !Array.isArray(record.entries) || record.entries.length !== refs.size
    ) return false;
    const seen = new Set<string>();
    for (const item of record.entries) {
      if (!shape(item, ["issue", "id", "size", "digest"])) return false;
      const { issue, id, size, digest } = item;
      if (
        typeof id !== "string" || seen.has(id) || !refs.has(id) ||
        refs.get(id) !== issue ||
        typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
        typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest)
      ) return false;
      seen.add(id);
      if (role === "source") baseline.set(id, { size, digest });
      else {
        const prior = baseline.get(id);
        if (!prior || prior.size !== size || prior.digest !== digest) {
          return false;
        }
      }
    }
  }
  return true;
}
