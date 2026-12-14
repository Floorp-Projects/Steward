import type { DatabaseSync } from "node:sqlite";
import { matchMigration, type Thread } from "./legacy_migration.ts";

type Owner = "legacy" | "steward";
class Conflict extends Error {}

// Own the inventory schema even on an empty delivery database. Older local
// inventories use objects and the two single-item columns for collision checks.
export class LegacyStore {
  constructor(private db: DatabaseSync) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS objects(ref TEXT PRIMARY KEY, snapshot TEXT);
    CREATE TABLE IF NOT EXISTS legacy(
      issue INTEGER PRIMARY KEY,thread TEXT UNIQUE,report TEXT,request TEXT,owner TEXT);
    CREATE TABLE IF NOT EXISTS handoffs(
      issue INTEGER PRIMARY KEY, account TEXT NOT NULL, original TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS inherited(
      ref TEXT PRIMARY KEY,issue INTEGER NOT NULL,kind TEXT NOT NULL,
      position INTEGER NOT NULL,pending INTEGER NOT NULL,
      UNIQUE(issue,kind,position));
    CREATE TRIGGER IF NOT EXISTS owner_changed AFTER UPDATE OF owner ON legacy
    WHEN NEW.owner <> OLD.owner BEGIN
      UPDATE handoffs SET generation=generation+1 WHERE issue=NEW.issue;
    END;`,
    );
  }

  import(legacy: unknown, candidate: unknown) {
    const checked = matchMigration(legacy, candidate);
    if (!checked.ok) return checked;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        this.db.prepare("SELECT 1 FROM handoffs WHERE account<>? LIMIT 1").get(
          checked.account,
        )
      ) {
        throw new Conflict();
      }
      let inserted = 0;
      for (const [issue, thread] of checked.threads) {
        const original = JSON.stringify(thread);
        const previous = this.db.prepare(
          "SELECT original FROM handoffs WHERE issue=?",
        ).get(issue);
        if (previous) {
          if (previous.original !== original) throw new Conflict();
          continue; // Never rewind ownership or processing progress on replay.
        }
        if (
          this.db.prepare("SELECT 1 FROM objects WHERE ref=? OR ref=?").get(
            "discord/" + issue,
            "discord/thread/" + thread.thread,
          )
        ) throw new Conflict();
        if (
          !this.db.prepare(
            "INSERT OR IGNORE INTO legacy(issue,thread,owner) VALUES(?,?,'legacy')",
          ).run(issue, thread.thread).changes
        ) throw new Conflict();
        this.db.prepare(
          "INSERT INTO handoffs(issue,account,original) VALUES(?,?,?)",
        )
          .run(issue, checked.account, original);
        this.saveItems(issue, thread);
        inserted++;
      }
      this.db.exec("COMMIT");
      return { ok: true, inserted } as const;
    } catch (e) {
      this.db.exec("ROLLBACK");
      if (e instanceof Conflict) {
        return { ok: false, reason: "conflict" } as const;
      }
      throw e;
    }
  }

  private saveItems(issue: number, thread: Thread) {
    const save = this.db.prepare(
      `INSERT OR IGNORE INTO inherited(ref,issue,kind,position,pending)
       SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM legacy WHERE report=? OR request=?)`,
    );
    const add = (
      ref: string,
      kind: string,
      index: number,
      pending: boolean,
    ) => {
      if (
        !save.run(ref, issue, kind, index, Number(pending), ref, ref).changes
      ) throw new Conflict();
    };
    thread.reports.forEach((ref, i) => add(ref, "report", i, false));
    thread.requests.forEach((r, i) =>
      add(r.id, "request", i, r.state === "pending")
    );
    thread.replies.forEach((r, i) =>
      add(r.id, "reply", i, r.state === "pending")
    );
  }

  get(issue: number) {
    const row = this.db.prepare(
      `SELECT account,original,generation,owner FROM handoffs JOIN legacy USING(issue) WHERE issue=?`,
    ).get(issue);
    if (!row) return null;
    const thread = JSON.parse(String(row.original)) as Thread;
    const done = new Set(
      this.db.prepare(
        "SELECT ref FROM inherited WHERE issue=? AND pending=0",
      ).all(issue).map((r) => r.ref),
    );
    for (const request of thread.requests) {
      if (done.has(request.id)) request.state = "done";
    }
    for (const reply of thread.replies) {
      if (done.has(reply.id)) reply.state = "handled";
    }
    return {
      ...thread,
      account: String(row.account),
      owner: row.owner as Owner,
      generation: Number(row.generation),
    };
  }

  // Acknowledgement after processing, never a command to send a message.
  complete(issue: number, owner: Owner, generation: number, ref: string) {
    return !!this.db.prepare(
      `UPDATE inherited SET pending=0 WHERE issue=? AND ref=? AND pending=1
       AND EXISTS (SELECT 1 FROM legacy JOIN handoffs USING(issue)
                   WHERE issue=inherited.issue AND owner=? AND generation=?)
       AND (kind='request' OR (kind='reply' AND NOT EXISTS (
         SELECT 1 FROM inherited earlier WHERE earlier.issue=inherited.issue
         AND earlier.kind='reply' AND earlier.pending=1 AND earlier.position<inherited.position)))`,
    ).run(issue, ref, owner, generation).changes;
  }

  switchOwner(issue: number, from: Owner, generation?: number) {
    // Only the pre-inventory, single-thread mock has no handoff generation.
    return !!this.db.prepare(
      `UPDATE legacy SET owner=? WHERE issue=? AND owner=?
       AND (SELECT generation FROM handoffs WHERE issue=legacy.issue) IS ?`,
    ).run(
      from === "legacy" ? "steward" : "legacy",
      issue,
      from,
      generation ?? null,
    ).changes;
  }
}
