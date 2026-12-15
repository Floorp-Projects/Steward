import type { DatabaseSync } from "node:sqlite";

// A POST response is a durable constraint on later lookup, not a receipt.
// An operation which lost the response entirely can still use the ordinary
// unique search and exact origin/body checks. Never replace a recorded ID.
export class CreationHints {
  constructor(
    private db: DatabaseSync,
    private table: "tracking_steps" | "knowledge_steps",
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS creation_hints(
      ledger TEXT NOT NULL,operation TEXT NOT NULL,remote TEXT NOT NULL,
      PRIMARY KEY(ledger,operation))`);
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
