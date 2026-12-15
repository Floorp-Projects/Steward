import { contention } from "./sqlite_contention.ts";
import type { DatabaseSync } from "node:sqlite";

// Serialize local intake in admission order. Never yield with a transaction
// open or with the shared connection's busy timeout changed.
export class IntakeWriter {
  private previous = Promise.resolve();
  private inside = false;
  constructor(private db: DatabaseSync) {}
  get writing() {
    return this.inside;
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
