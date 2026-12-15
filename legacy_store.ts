import type { DatabaseSync } from "node:sqlite";
import {
  matchMigration,
  restoredThread,
  type Thread,
} from "./legacy_migration.ts";

type Owner = "legacy" | "steward";
class Conflict extends Error {}

// Callers may already have an open transaction. Roll back this unit even
// when the caller catches an error and later commits other work.
function atomic<T>(db: DatabaseSync, write: () => T): T {
  const own = !db.isTransaction;
  db.exec(own ? "BEGIN IMMEDIATE" : "SAVEPOINT inherited_write");
  try {
    const result = write();
    db.exec(own ? "COMMIT" : "RELEASE inherited_write");
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec(
        own
          ? "ROLLBACK"
          : "ROLLBACK TO inherited_write; RELEASE inherited_write",
      );
    }
    throw error;
  }
}

// Older databases only recorded a mutable pending bit. Preserve the last
// locally recorded state once, without inventing an owner for historical work.
function initializeProgress(db: DatabaseSync) {
  atomic(db, () => {
    const marker = db.prepare("PRAGMA table_info(handoffs)").all().some((c) =>
      c.name === "completed"
    );
    const receipts = !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inherited_completions'",
    ).get();
    if (marker !== receipts) {
      throw Error("Incomplete inherited progress ledger");
    }
    if (!marker) {
      db.exec(
        `ALTER TABLE handoffs ADD COLUMN completed INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE inherited_completions(
          ref TEXT PRIMARY KEY NOT NULL, issue INTEGER NOT NULL, generation INTEGER);
        CREATE INDEX completions_by_issue ON inherited_completions(issue);`,
      );
      const backfill = db.prepare(`INSERT INTO inherited_completions(ref,issue)
        SELECT ref,issue FROM inherited WHERE ref=? AND issue=? AND pending=0`);
      for (
        const row of db.prepare("SELECT issue,account,original FROM handoffs")
          .all()
      ) {
        const thread = restoredThread(
          Number(row.issue),
          row.account,
          row.original,
        );
        if (!thread) continue; // checkedThread will reject the invalid inventory.
        for (const item of [...thread.requests, ...thread.replies]) {
          if (item.state === "pending") backfill.run(item.id, row.issue);
        }
      }
      db.exec(
        `UPDATE handoffs SET completed=(SELECT count(*) FROM inherited_completions WHERE issue=handoffs.issue)`,
      );
    }
  });
}

// Keep the immutable registration separate from the operational rows.
// A missing thread must not look like a first import or a free alias.
export function registrationSchema(db: DatabaseSync) {
  const n = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE
   (type='table' AND name='handoff_registrations') OR
   (type='trigger' AND name='record_handoff' AND tbl_name='handoffs')`).get()
    ?.n;
  if (n !== 0 && n !== 2) throw Error("Incomplete handoff registration ledger");
  return n === 2;
}
function initializeRegistrations(db: DatabaseSync) {
  if (registrationSchema(db)) return;
  const rows = `SELECT h.issue,l.thread,h.account,h.original FROM handoffs h
    JOIN legacy l ON l.issue=h.issue`;
  db.exec(`CREATE TABLE handoff_registrations(
    issue INTEGER PRIMARY KEY, thread TEXT NOT NULL UNIQUE,
    account TEXT NOT NULL, original TEXT NOT NULL);
    INSERT INTO handoff_registrations ${rows};
    CREATE TRIGGER record_handoff AFTER INSERT ON handoffs BEGIN
      INSERT INTO handoff_registrations
        VALUES(NEW.issue,(SELECT thread FROM legacy WHERE issue=NEW.issue),NEW.account,NEW.original);
    END;`);
}

// Run only for whole-inventory operations inside a single SQLite snapshot.
export function registrationsMatch(db: DatabaseSync) {
  if (!registrationSchema(db)) return true; // Detached pre-upgrade copy.
  return !db.prepare(`SELECT 1 WHERE EXISTS(
    SELECT 1 FROM handoff_registrations r LEFT JOIN handoffs h USING(issue)
      LEFT JOIN legacy l USING(issue)
      WHERE h.original IS NOT r.original OR h.account IS NOT r.account OR l.thread IS NOT r.thread
  ) OR EXISTS(SELECT 1 FROM handoffs h LEFT JOIN handoff_registrations r USING(issue)
    WHERE r.issue IS NULL)`).get();
}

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
    initializeProgress(db);
    atomic(db, () => initializeRegistrations(db));
  }

  // Batch registration is also used after native provisioning. It cannot
  // certify coverage. Use importInventory before starting new creations.
  import(legacy: unknown, candidate: unknown) {
    return this.register(legacy, candidate, false);
  }
  importInventory(legacy: unknown, candidate: unknown) {
    return this.register(legacy, candidate, true);
  }
  private register(legacy: unknown, candidate: unknown, whole: boolean) {
    const checked = matchMigration(legacy, candidate);
    if (!checked.ok) return checked;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !registrationsMatch(this.db) ||
        this.db.prepare("SELECT 1 FROM handoffs WHERE account<>? LIMIT 1").get(
          checked.account,
        )
      ) {
        throw new Conflict();
      }
      // Both exports can omit the same issue. A confirmed whole inventory
      // must also cover every prior registration in this transaction.
      if (whole) {
        if (
          this.db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_creations'",
          ).get() &&
          this.db.prepare("SELECT 1 FROM discord_creations LIMIT 1").get()
        ) throw new Conflict();
        for (
          const row of this.db.prepare("SELECT issue FROM legacy").iterate()
        ) {
          if (
            typeof row.issue !== "number" || !checked.threads.has(row.issue)
          ) throw new Conflict();
        }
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
        if (!this.get(issue)) throw new Conflict();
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
    return atomic(this.db, () => !!this.get(issue) && update());
  }

  // Acknowledgement after processing, never a command to send a message.
  complete(issue: number, owner: Owner, generation: number, ref: string) {
    return completeInherited(this.db, issue, owner, generation, [ref]);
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
    return checkedThread(threadQueries(db), issue);
  } finally {
    if (own) db.exec("ROLLBACK");
  }
}
// Keep prepared statements local to the caller's snapshot. No rows are
// cached across refreshes, ownership transfers or changes of visibility.
function threadQueries(db: DatabaseSync) {
  return {
    row: db.prepare(`SELECT account,original,generation,owner,thread,completed
    FROM handoffs JOIN legacy USING(issue) WHERE issue=?`),
    registered: registrationSchema(db)
      ? db.prepare(
        "SELECT 1 FROM handoff_registrations WHERE issue=? AND thread=? AND account=? AND original=?",
      )
      : undefined,
    receipts: db.prepare(
      "SELECT ref,generation FROM inherited_completions WHERE issue=?",
    ),
    items: db.prepare(
      "SELECT ref,kind,position,pending FROM inherited WHERE issue=?",
    ),
  };
}

export function* registeredHandoffs(
  db: DatabaseSync,
  issues: Iterable<number>,
) {
  if (!db.isTransaction) throw Error("Snapshot required");
  const queries = threadQueries(db);
  if (!queries.registered) throw Error("Missing registration ledger");
  for (const issue of issues) {
    yield [issue, checkedThread(queries, issue)] as const;
  }
}

function checkedThread(
  queries: ReturnType<typeof threadQueries>,
  issue: number,
) {
  const row = queries.row.get(issue);
  if (
    !row ||
    (queries.registered &&
      !queries.registered.get(issue, row.thread, row.account, row.original))
  ) return null;
  const generation = Number(row.generation);
  const thread = restoredThread(issue, row.account, row.original);
  if (
    !thread || thread.thread !== row.thread ||
    !Number.isSafeInteger(generation) || generation < 0 ||
    row.owner !== (generation % 2 ? "steward" : "legacy")
  ) return null;
  const receipts = new Map(
    queries.receipts.all(issue).map((r) => [r.ref, r.generation]),
  );
  if (receipts.size !== row.completed) return null;
  const items = new Map(
    queries.items.all(issue).map((r) => [r.ref, r]),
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
    let lastGeneration = -1;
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
        if (item.state === "pending") {
          if (kind === "reply" && waiting) return null;
          const when = receipts.get(item.id);
          if (when === undefined) return null;
          // A legacy baseline precedes every recorded acknowledgement.
          if (
            when !== null &&
            (typeof when !== "number" || !Number.isSafeInteger(when) ||
              when < 0 || when > generation)
          ) return null;
          if (kind === "reply") {
            if ((when ?? -1) < lastGeneration) return null;
            lastGeneration = when ?? -1;
          }
          receipts.delete(item.id);
        }
        item.state = kind === "request" ? "done" : "handled";
      } else return null;
    }
  }
  if (receipts.size) return null;
  return {
    ...thread,
    account: String(row.account),
    owner: row.owner as Owner,
    generation,
  };
}
// Also used on a detached, already validated delivery copy. Do not run
// schema initialization or migrations in the middle of an ownership change.
export function completeInherited(
  db: DatabaseSync,
  issue: number,
  owner: Owner,
  generation: number,
  refs: readonly string[],
) {
  return atomic(db, () => {
    if (!refs.length || !readHandoff(db, issue)) return false;
    const complete = db.prepare(
      `UPDATE inherited SET pending=0 WHERE issue=? AND ref=? AND pending=1
       AND EXISTS (SELECT 1 FROM legacy JOIN handoffs USING(issue)
                   WHERE issue=inherited.issue AND owner=? AND generation=?)
       AND (kind='request' OR (kind='reply' AND NOT EXISTS (
         SELECT 1 FROM inherited earlier WHERE earlier.issue=inherited.issue
         AND earlier.kind='reply' AND earlier.pending=1 AND earlier.position<inherited.position)))`,
    );
    const receipt = db.prepare(
      "INSERT INTO inherited_completions(ref,issue,generation) VALUES(?,?,?)",
    );
    const record = db.prepare(
      "UPDATE handoffs SET completed=completed+1 WHERE issue=?",
    );
    for (const [i, ref] of refs.entries()) {
      if (!complete.run(issue, ref, owner, generation).changes) {
        if (!i) return false;
        throw Error("Incomplete inherited batch");
      }
      if (
        !receipt.run(ref, issue, generation).changes ||
        !record.run(issue).changes
      ) throw Error("Missing inherited completion");
    }
    return true;
  });
}
