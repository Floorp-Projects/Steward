import type { DatabaseSync } from "node:sqlite";

type LedgerTable = "tracking_steps" | "knowledge_steps";

// A POST response is a durable constraint on later lookup, not a receipt.
// An operation which lost the response entirely can still use the ordinary
// unique search and exact origin/body checks. Never replace a recorded ID.
export class CreationHints {
  constructor(
    private db: DatabaseSync,
    private table: LedgerTable,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS creation_hints(
      ledger TEXT NOT NULL,operation TEXT NOT NULL,remote TEXT NOT NULL,
      PRIMARY KEY(ledger,operation))`);
  }
  // Check only the affected stream. A hint on an append is invalid even
  // when its value happens to match the original creation.
  matches(
    stream: { service: string; issue: number } | { featureHash: string },
    expected?: string,
  ) {
    const tracking = "service" in stream;
    if (tracking !== (this.table === "tracking_steps")) {
      throw Error("Wrong creation ledger");
    }
    const where = tracking ? "s.service=? AND s.issue=?" : "s.feature=?";
    const args = tracking
      ? [stream.service, stream.issue]
      : [stream.featureHash];
    // Keep the indexed stream on the outside of the join, including
    // when the shared hints table contains many unrelated cases.
    const rows = this.db.prepare(`SELECT h.remote,s.serial,s.result,
      json_type(s.intent,'$.prior') AS previous,json_extract(s.result,'$.id') AS confirmed,
      (SELECT MIN(s.serial) FROM ${this.table} s WHERE ${where}) AS first
      FROM ${this.table} s CROSS JOIN creation_hints h
      WHERE ${where} AND h.ledger=? AND h.operation=s.operation LIMIT 2`)
      .all(...args, ...args, this.table);
    const [row] = rows;
    return !row || (rows.length === 1 && row.serial === row.first &&
      validHint(row) && (expected === undefined || expected === row.remote));
  }
  get(key: string, reported?: string) {
    if (reported !== undefined) {
      if (!/^[1-9][0-9]{0,29}$/.test(reported)) {
        throw Error("Invalid creation response");
      }
      this.db.prepare(
        `INSERT OR IGNORE INTO creation_hints(ledger,operation,remote)
        SELECT ?,operation,? FROM ${this.table} WHERE operation=? AND
        (result IS NULL OR json_extract(result,'$.id')=?)`,
      ).run(this.table, reported, key, reported);
    }
    const row = this.db.prepare(
      "SELECT remote FROM creation_hints WHERE ledger=? AND operation=?",
    ).get(this.table, key);
    if (!row && reported === undefined) return;
    const id = row?.remote;
    if (
      typeof id !== "string" || !/^[1-9][0-9]{0,29}$/.test(id) ||
      (reported !== undefined && reported !== id)
    ) throw Error("Creation identity mismatch");
    return id;
  }
}
function validHint(row: Record<string, unknown>) {
  return row.previous === null && typeof row.remote === "string" &&
    /^[1-9][0-9]{0,29}$/.test(row.remote) &&
    (row.result === null || row.confirmed === row.remote);
}

// Detached snapshots may predate the hint table or have lost the response
// entirely. A present hint must belong to an original creation and agree
// with the receipt if that receipt was saved.
export function validCreationHints(db: DatabaseSync, table: LedgerTable) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name='creation_hints' COLLATE NOCASE",
    ).get()
  ) return true;
  const seen = new Set<string>();
  for (
    const row of db.prepare(`SELECT h.operation,h.remote,s.operation AS owner,
    json_type(s.intent,'$.prior') AS previous,s.result,
    json_extract(s.result,'$.id') AS confirmed
    FROM creation_hints h LEFT JOIN ${table} s ON h.operation=s.operation
    WHERE h.ledger=?`).iterate(table)
  ) {
    if (
      typeof row.operation !== "string" || row.operation !== row.owner ||
      seen.has(row.operation) ||
      !validHint(row)
    ) return false;
    seen.add(row.operation);
  }
  return true;
}
