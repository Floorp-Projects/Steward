import type { DatabaseSync } from "node:sqlite";
import { BeforeDispatch } from "./outbox.ts";
import { contention } from "./sqlite_contention.ts";

// Only contention acquiring the initial writer proves that this attempt
// did not reserve a send. Never use for receipt writes or reconciliation.
export function beginDispatchClaim(db: DatabaseSync) {
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (contention(error)) throw new BeforeDispatch("Delivery ledger busy");
    throw error;
  }
}
