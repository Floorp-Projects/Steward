import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readInventoryFile } from "./discord_inventory_file.ts";
import { inventory } from "./legacy_migration.ts";
import type { Copy } from "./snapshot.ts";

export type Measurements = { source: Copy; legacy: Copy; candidate: Copy };

export function pinCopies(
  { source, legacy, candidate }: Measurements,
): Measurements {
  return {
    source: { ...source },
    legacy: { ...legacy },
    candidate: { ...candidate },
  };
}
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
// Retain only a commitment to the checked input set. The content digests
// themselves stay outside the delivery database.
export function measurementBinding(
  inputs: Measurements,
  records: Measurements,
) {
  const binding = createHash("sha256").update(JSON.stringify([
    "discord-measurements-v1",
    inputs.source.digest,
    inputs.legacy.digest,
    inputs.candidate.digest,
    records.source.digest,
    records.legacy.digest,
    records.candidate.digest,
  ])).digest("hex");
  return "sha256:" + binding;
}
export function recordMeasurements(
  db: DatabaseSync,
  inputs: Measurements,
  records: Measurements,
) {
  db.exec(
    "CREATE TABLE discord_measurements(id INTEGER PRIMARY KEY CHECK(id=1),source TEXT NOT NULL,binding TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO discord_measurements VALUES(1,?,?)").run(
    inputs.source.digest,
    measurementBinding(inputs, records),
  );
}
export function measurementAnchor(db: DatabaseSync, source?: string) {
  const type = db.prepare(
    "SELECT type FROM sqlite_schema WHERE name='discord_measurements' COLLATE NOCASE",
  ).get();
  if (!type) return null;
  if (type.type !== "table") throw Error("Invalid measurement ledger");
  const rows = db.prepare("SELECT * FROM discord_measurements LIMIT 2").all();
  const row = rows[0];
  if (
    rows.length !== 1 || row.id !== 1 || Object.keys(row).length !== 3 ||
    typeof row.source !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(row.source) ||
    (source !== undefined && source !== row.source) ||
    typeof row.binding !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(row.binding)
  ) throw Error("Invalid measurement binding");
  return [row.source, row.binding];
}
