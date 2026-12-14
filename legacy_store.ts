import type { DatabaseSync } from "node:sqlite";
import {
  matchMigration,
  restoredThread,
  type Thread,
} from "./legacy_migration.ts";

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
          if (previous.original !== original || !this.get(issue)) {
            throw new Conflict();
          }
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
    return readHandoff(this.db, issue);
  }

  private guarded(issue: number, update: () => boolean) {
    const own = !this.db.isTransaction;
    if (own) this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = !!this.get(issue) && update();
      if (own) this.db.exec("COMMIT");
      return changed;
    } finally {
      if (own && this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  // Acknowledgement after processing, never a command to send a message.
  complete(issue: number, owner: Owner, generation: number, ref: string) {
    return this.guarded(issue, () =>
      !!this.db.prepare(
        `UPDATE inherited SET pending=0 WHERE issue=? AND ref=? AND pending=1
       AND EXISTS (SELECT 1 FROM legacy JOIN handoffs USING(issue)
                   WHERE issue=inherited.issue AND owner=? AND generation=?)
       AND (kind='request' OR (kind='reply' AND NOT EXISTS (
         SELECT 1 FROM inherited earlier WHERE earlier.issue=inherited.issue
         AND earlier.kind='reply' AND earlier.pending=1 AND earlier.position<inherited.position)))`,
      ).run(issue, ref, owner, generation).changes);
  }

  switchOwner(issue: number, from: Owner, generation?: number) {
    // Only the pre-inventory, single-thread mock has no handoff generation.
    const update = () =>
      !!this.db.prepare(
        `UPDATE legacy SET owner=? WHERE issue=? AND owner=?
       AND (SELECT generation FROM handoffs WHERE issue=legacy.issue) IS ?`,
      ).run(
        from === "legacy" ? "steward" : "legacy",
        issue,
        from,
        generation ?? null,
      ).changes;
    if (generation === undefined) {
      return !!this.db.prepare(
        "SELECT 1 FROM legacy WHERE issue=? AND report IS NOT NULL AND request IS NOT NULL",
      ).get(issue) && update();
    }
    return this.guarded(issue, update);
  }
}

// Read the header and every inherited item in a single SQLite snapshot.
// A missing completed row must never turn back into work after a restore.
export function readHandoff(db: DatabaseSync, issue: number) {
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN");
  try {
    return checkedThread(db, issue);
  } finally {
    if (own) db.exec("ROLLBACK");
  }
}
function checkedThread(db: DatabaseSync, issue: number) {
  const row = db.prepare(`SELECT account,original,generation,owner,thread
    FROM handoffs JOIN legacy USING(issue) WHERE issue=?`).get(issue);
  if (!row) return null;
  const generation = Number(row.generation);
  const thread = restoredThread(issue, row.account, row.original);
  if (
    !thread || thread.thread !== row.thread ||
    !Number.isSafeInteger(generation) || generation < 0 ||
    row.owner !== (generation % 2 ? "steward" : "legacy")
  ) return null;
  const items = new Map(
    db.prepare("SELECT ref,kind,position,pending FROM inherited WHERE issue=?")
      .all(issue).map((r) => [r.ref, r]),
  );
  if (
    items.size !==
      thread.reports.length + thread.requests.length + thread.replies.length
  ) return null;
  for (const [index, ref] of thread.reports.entries()) {
    const r = items.get(ref);
    if (r?.kind !== "report" || r.position !== index || r.pending !== 0) {
      return null;
    }
  }
  for (const kind of ["request", "reply"] as const) {
    let waiting = false;
    for (
      const [index, item]
        of (kind === "request" ? thread.requests : thread.replies).entries()
    ) {
      const r = items.get(item.id);
      if (r?.kind !== kind || r.position !== index) return null;
      if (r.pending === 1) {
        if (item.state !== "pending") return null;
        waiting = true;
      } else if (r.pending === 0) {
        if (kind === "reply" && waiting && item.state === "pending") {
          return null;
        }
        item.state = kind === "request" ? "done" : "handled";
      } else return null;
    }
  }
  return {
    ...thread,
    account: String(row.account),
    owner: row.owner as Owner,
    generation,
  };
}
