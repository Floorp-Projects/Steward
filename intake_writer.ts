import { contention } from "./sqlite_contention.ts";
import type { DatabaseSync } from "node:sqlite";

export class DeliveryConflict extends Error {}

// Serialize local intake in admission order. Never yield with a transaction
// open or with the shared connection's busy timeout changed.
export class IntakeWriter {
  private previous = Promise.resolve();
  private inside = false;
  constructor(private db: DatabaseSync) {}
  get writing() {
    return this.inside;
  }
  // Check and bind only deliveries recorded by the domain handler. An
  // ignored event may become eligible later. Legacy rows prove only issue
  // ownership, so never infer their original digest from a later replay.
  delivery(id: string, issue: number, digest: string, write: () => boolean) {
    return this.record(() => {
      const seen = this.db.prepare(`SELECT d.issue,r.digest FROM deliveries d
        LEFT JOIN webhook_receipts r ON d.id=r.delivery WHERE d.id=?`).get(id);
      if (seen) {
        if (
          seen.issue !== issue ||
          (seen.digest !== null && seen.digest !== digest)
        ) throw new DeliveryConflict();
        return false;
      }
      const changed = write();
      const saved = this.db.prepare("SELECT issue FROM deliveries WHERE id=?")
        .get(id);
      if (saved) {
        if (saved.issue !== issue) throw new DeliveryConflict();
        this.db.prepare(
          "INSERT INTO webhook_receipts(delivery,digest) VALUES(?,?)",
        ).run(id, digest);
      } else if (changed) throw Error("Missing delivery record");
      return changed;
    });
  }
  record(write: () => boolean, waitMs = 3000) {
    if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 3000) {
      throw Error("Invalid intake deadline");
    }
    const expires = performance.now() + waitMs;
    const result = this.previous.then(async () => {
      while (performance.now() < expires) {
        const applied = this.attempt(write);
        if (applied !== undefined) return applied;
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.max(1, Math.min(20, expires - performance.now())),
          )
        );
      }
      throw Error("Intake busy");
    });
    this.previous = result.then(() => {}, () => {});
    return result;
  }
  private attempt(write: () => boolean) {
    const db = this.db;
    if (db.isTransaction) throw Error("Intake transaction already open");
    const old = Number(db.prepare("PRAGMA busy_timeout").get()?.timeout);
    if (!Number.isSafeInteger(old) || old < 0) {
      throw Error("Unknown lock policy");
    }
    db.exec("PRAGMA busy_timeout=0");
    try {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (contention(error)) return;
        throw error;
      }
      this.inside = true;
      try {
        const value = write();
        if (typeof value !== "boolean") {
          throw Error("Expected synchronous intake");
        }
        db.exec("COMMIT");
        return value;
      } finally {
        this.inside = false;
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    } finally {
      db.exec("PRAGMA busy_timeout=" + old);
    }
  }
}
