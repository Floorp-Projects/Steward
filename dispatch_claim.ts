import type { DatabaseSync } from "node:sqlite";
import { BeforeDispatch } from "./outbox.ts";
import { contention } from "./sqlite_contention.ts";

// For a new local intent only. Never wrap a remote operation, receipt or
// reconciliation in this transaction. A declined claim leaves no changes.
export function reserveDispatch(db: DatabaseSync, claim: () => boolean) {
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (contention(error)) throw new BeforeDispatch("Delivery ledger busy");
    throw error;
  }
  try {
    if (claim() !== true) return false;
    commitDispatchClaim(db);
    return true;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

// A failed COMMIT by itself proves nothing. Only a live, uncommitted
// reservation whose rollback we completed can restore the caller's try.
function commitDispatchClaim(db: DatabaseSync) {
  try {
    db.exec("COMMIT");
  } catch (error) {
    if (contention(error) && db.isTransaction) {
      db.exec("ROLLBACK");
      throw new BeforeDispatch("Delivery reservation rolled back");
    }
    throw error;
  }
}
