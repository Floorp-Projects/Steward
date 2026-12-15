import { requireOpeningInventory } from "./opening_inventory.ts";
import type { DatabaseSync } from "node:sqlite";
import { exactFields, parseUniqueJson } from "./unique_json.ts";
import { REPO } from "./queue.ts";

const limit = 256 * 1024;
export function readAuditBatch() {
  const bytes = new Uint8Array(limit + 1);
  let used = 0;
  while (used <= limit) {
    const n = Deno.stdin.readSync(bytes.subarray(used));
    if (n === null) return bytes.subarray(0, used);
    if (!n) break;
    used += n;
  }
  throw Error("Invalid audit input");
}

// Compare only the supplied expected deliveries in one read transaction.
// Never include delivery, issue, hash or body in the report.
export function auditDeliveries(
  db: DatabaseSync,
  id: number,
  bytes: Uint8Array,
) {
  if (bytes.length > limit) throw Error("Oversized audit input");
  const batch: unknown = parseUniqueJson(bytes);
  if (
    !exactFields(batch, ["repo", "installation", "expected"]) ||
    batch.repo !== REPO ||
    batch.installation !== id || !Array.isArray(batch.expected) ||
    !batch.expected.length || batch.expected.length > 1000
  ) {
    throw Error("Invalid audit batch");
  }
  const recorded = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='webhook_receipts'",
  ).get();
  const lookup = db.prepare(
    recorded
      ? `SELECT d.issue,r.digest FROM deliveries d
 LEFT JOIN webhook_receipts r ON r.delivery=d.id WHERE d.id=?`
      : "SELECT issue,NULL AS digest FROM deliveries WHERE id=?",
  );
  const seen = new Set<string>();
  const report = {
    matched: 0,
    idOnly: [] as number[],
    missing: [] as number[],
    conflict: [] as number[],
  };
  for (const [index, row] of batch.expected.entries()) {
    validateRow(row);
    if (seen.has(row.delivery)) throw Error("Duplicate delivery");
    seen.add(row.delivery);
    const saved = lookup.get(row.delivery);
    if (!saved) report.missing.push(index + 1);
    else if (
      saved.issue !== row.issue ||
      (saved.digest !== null && row.digest !== null &&
        saved.digest !== row.digest)
    ) report.conflict.push(index + 1);
    else if (saved.digest === null || row.digest === null) {
      report.idOnly.push(index + 1);
    } else report.matched++;
  }
  return report;
}
function validateRow(
  row: unknown,
): asserts row is { delivery: string; issue: number; digest: string | null } {
  if (
    !exactFields(row, ["delivery", "issue", "digest"]) ||
    typeof row.delivery !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(row.delivery) ||
    typeof row.issue !== "number" || !Number.isSafeInteger(row.issue) ||
    row.issue < 1 ||
    (row.digest !== null &&
      (typeof row.digest !== "string" || !/^[0-9a-f]{64}$/.test(row.digest)))
  ) throw Error("Invalid audit row");
}

export function* readInventory() {
  if (Deno.stdin.isTerminal()) throw Error("Expected inventory pipe");
  const buffer = new Uint8Array(16384);
  for (;;) {
    const n = Deno.stdin.readSync(buffer);
    if (n === null) return;
    if (!n) throw Error("Incomplete inventory");
    yield buffer.subarray(0, n);
  }
}

// Independent sender inventory in binary delivery-ID order. Keep one
// bounded line in memory, even when a pipe splits a UTF-8 sequence.
function* lines(chunks: Iterable<Uint8Array>): Generator<unknown> {
  const line = new Uint8Array(1024);
  let used = 0;
  for (const chunk of chunks) {
    for (const byte of chunk) {
      if (byte === 10) {
        yield parseUniqueJson(line.subarray(0, used));
        used = 0;
      } else {
        if (used === line.length) throw Error("Long inventory line");
        line[used++] = byte;
      }
    }
  }
  if (used) yield parseUniqueJson(line.subarray(0, used));
}

// Only an isolated receiver can expect every delivery to have a receipt.
// Missing digests, extra rows on either side and partial exports all block.
export function requireInventory(
  db: DatabaseSync,
  id: number,
  chunks: Iterable<Uint8Array>,
  reviewed = false,
) {
  compareInventory(db, id, chunks, reviewed ? "reviewed" : "deliveries");
}

// Merge two ordered streams. Positions count records from one, excluding
// the header. Never return partial counts if the tail of either side is invalid.
export function compareInventory(
  db: DatabaseSync,
  id: number,
  chunks: Iterable<Uint8Array>,
  mode: "diagnose" | "reviewed" | "deliveries" = "diagnose",
) {
  try {
    const input = lines(chunks);
    const strict = mode !== "diagnose";
    if (mode === "reviewed") requireOpeningInventory(db, REPO, id, input);
    const header: unknown = input.next().value;
    const stored = db.prepare("SELECT count(*) AS n FROM deliveries").get()?.n;
    if (
      !exactFields(header, ["repo", "installation", "count"]) ||
      header.repo !== REPO || header.installation !== id ||
      typeof header.count !== "number" || !Number.isSafeInteger(header.count) ||
      header.count < 1 || (strict && header.count !== stored) ||
      stored !==
        db.prepare("SELECT count(*) AS n FROM webhook_receipts").get()?.n
    ) throw Error();
    const count = header.count;
    const result = {
      matched: 0,
      senderOnly: 0,
      receiverOnly: 0,
      conflict: 0,
      firstSenderOnly: null as number | null,
      firstReceiverOnly: null as number | null,
      firstConflict: null as number | null,
    };
    let sent = 0, received = 0, previous = "", lastStored = "";
    const next = () => {
      const item = input.next();
      if (item.done) {
        if (sent !== count) throw Error();
        return;
      }
      const row = item.value;
      validateRow(row);
      if (++sent > count || row.delivery <= previous || row.digest === null) {
        throw Error();
      }
      previous = row.delivery;
      return row;
    };
    let row = next();
    const senderOnly = () => {
      if (strict) throw Error();
      result.firstSenderOnly ??= sent;
      result.senderOnly++;
      row = next();
    };
    for (
      const saved of db.prepare(
        `SELECT d.id AS delivery,d.issue,r.digest FROM deliveries d
      LEFT JOIN webhook_receipts r ON r.delivery=d.id ORDER BY d.id COLLATE BINARY`,
      ).iterate()
    ) {
      validateRow(saved);
      if (saved.digest === null || saved.delivery <= lastStored) throw Error();
      lastStored = saved.delivery;
      received++;
      while (row && row.delivery < saved.delivery) senderOnly();
      if (!row || row.delivery > saved.delivery) {
        if (strict) throw Error();
        result.firstReceiverOnly ??= received;
        result.receiverOnly++;
        continue;
      }
      if (row.issue !== saved.issue || row.digest !== saved.digest) {
        if (strict) throw Error();
        result.firstConflict ??= sent;
        result.conflict++;
      } else result.matched++;
      row = next();
    }
    while (row) senderOnly();
    if (received !== stored) throw Error();
    return result;
  } catch {
    throw Error("Receiver inventory check failed");
  }
}
