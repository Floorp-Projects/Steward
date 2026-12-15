import type { DatabaseSync } from "node:sqlite";

export type PrivatePosition = { after: number; through: number };
export type Referral = { id: number; issue: number; reference: string };
export type Acceptance = Referral & {
  authority: string;
  record: number;
  recipient: number;
  outcome: "accepted";
};
// The trusted local reader must verify a human acceptance in the private
// destination. No outbound publication, raw content or dashboard access.
export type AcceptanceIndex = {
  authority: string;
  lookup: (reference: string) => Acceptance | null;
};
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export class PrivateHandoffs {
  constructor(private db: DatabaseSync) {
    // Security holds are terminal. Capture insert, later reclassification and
    // old quarantines. Identity survives restart and is independent of issue order.
    db.exec(`CREATE TABLE IF NOT EXISTS private_referrals(
 id INTEGER PRIMARY KEY, issue INTEGER UNIQUE NOT NULL,
 reference TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(16)))),
 created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 authority TEXT,record INTEGER,recipient INTEGER,confirmed TEXT,
 UNIQUE(authority,record));
 CREATE TABLE IF NOT EXISTS private_sweeps(
 authority TEXT NOT NULL, origin TEXT NOT NULL, revision INTEGER NOT NULL,
 position INTEGER NOT NULL, through INTEGER,PRIMARY KEY(authority,origin));
 CREATE TABLE IF NOT EXISTS private_dispatches(
 reference TEXT PRIMARY KEY, id INTEGER UNIQUE NOT NULL, issue INTEGER UNIQUE NOT NULL,
 authority TEXT NOT NULL, origin TEXT NOT NULL, started TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
 CREATE INDEX IF NOT EXISTS private_destination ON private_dispatches(authority,origin,id);
 CREATE INDEX IF NOT EXISTS awaiting_private_acceptance ON private_referrals(id) WHERE confirmed IS NULL;
 CREATE TRIGGER IF NOT EXISTS private_insert AFTER INSERT ON jobs WHEN NEW.hold='security'
 BEGIN INSERT INTO private_referrals(issue) VALUES(NEW.issue) ON CONFLICT(issue) DO NOTHING; END;
 CREATE TRIGGER IF NOT EXISTS private_update AFTER UPDATE OF hold ON jobs WHEN NEW.hold='security'
 BEGIN INSERT INTO private_referrals(issue) VALUES(NEW.issue) ON CONFLICT(issue) DO NOTHING; END;
 INSERT INTO private_referrals(issue) SELECT issue FROM jobs WHERE hold='security'
 ON CONFLICT(issue) DO NOTHING;`);
    // Only backfill on the schema transition. Never repair missing evidence
    // on reopen by assuming the surviving destination is correct.
    if (
      !db.prepare("PRAGMA table_info(private_referrals)").all().some((c) =>
        c.name === "target"
      )
    ) {
      db.exec(`ALTER TABLE private_referrals ADD COLUMN target TEXT;
        UPDATE private_referrals AS r SET target=(SELECT json_array(d.authority,d.origin) FROM private_dispatches d
          WHERE d.id=r.id AND d.issue=r.issue AND d.reference=r.reference);`);
    }
    db.exec(
      `CREATE TRIGGER IF NOT EXISTS private_dispatch_target AFTER INSERT ON private_dispatches
      BEGIN
        UPDATE private_referrals SET target=json_array(NEW.authority,NEW.origin)
        WHERE id=NEW.id AND issue=NEW.issue AND reference=NEW.reference AND target IS NULL;
        SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Private reservation mismatch') END;
      END;`,
    );
  }
  // Persist before transport. A missing response, including a crash just
  // before dispatch, never authorizes a second write or a destination change.
  dispatch(
    ref: Referral,
    authority: string,
    origin: string,
    mode: number,
    submit: boolean,
  ) {
    const { id, issue, reference } = ref;
    if (
      this.db.isTransaction || !positive(id) || !positive(issue) ||
      typeof reference !== "string" || !/^[a-f0-9]{32}$/.test(reference)
    ) return null;
    const eligible = `FROM private_referrals r JOIN jobs j USING(issue)
    WHERE r.id=? AND r.issue=? AND r.reference=? AND r.confirmed IS NULL AND j.hold='security'
    AND (SELECT mode FROM settings)='running' AND (SELECT revision FROM mode_revision WHERE id=1)=?`;
    if (
      submit &&
      this.db.prepare(
        `INSERT INTO private_dispatches(reference,id,issue,authority,origin)
      SELECT r.reference,r.id,r.issue,?,? ${eligible} AND r.target IS NULL ON CONFLICT DO NOTHING`,
      ).run(authority, origin, id, issue, reference, mode).changes
    ) return "submit";
    return this.db.prepare(`SELECT 1 ${eligible}
    AND EXISTS(SELECT 1 FROM private_dispatches d WHERE d.reference=r.reference AND d.issue=r.issue AND d.id=r.id AND d.authority=? AND d.origin=? AND r.target=json_array(d.authority,d.origin))`)
        .get(id, issue, reference, mode, authority, origin)
      ? "lookup"
      : null;
  }
  private validatePage(limit: number, after: number) {
    if (
      !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(after) || after < 0
    ) throw Error("Invalid page");
  }
  // Private positions must never appear in general service reports.
  cursor(authority: string, origin: string) {
    const row = this.db.prepare(
      "SELECT position,through,revision FROM private_sweeps WHERE authority=? AND origin=?",
    ).get(authority, origin);
    if (!row) return { revision: 0, position: undefined };
    const { position: after, through, revision } = row;
    if (
      typeof revision !== "number" || !positive(revision) ||
      revision >= Number.MAX_SAFE_INTEGER || typeof after !== "number" ||
      !Number.isSafeInteger(after) || after < 0
    ) throw Error("Invalid private sweep");
    if (through === null && after === 0) {
      return { revision, position: undefined };
    }
    if (typeof through !== "number" || !positive(through) || through <= after) {
      throw Error("Invalid private position");
    }
    return { revision, position: { after, through } };
  }
  advance(
    authority: string,
    origin: string,
    mode: number,
    revision: number,
    next: PrivatePosition | null,
  ) {
    return this.db.prepare(
      `INSERT INTO private_sweeps(authority,origin,revision,position,through)
    SELECT ?,?,?,?,? WHERE (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?
      AND coalesce((SELECT revision FROM private_sweeps WHERE authority=? AND origin=?),0)=?
    ON CONFLICT(authority,origin) DO UPDATE SET revision=excluded.revision,position=excluded.position,through=excluded.through`,
    )
      .run(
        authority,
        origin,
        revision + 1,
        next?.after ?? 0,
        next?.through ?? null,
        mode,
        authority,
        origin,
        revision,
      ).changes === 1;
  }
  awaiting(
    authority: string,
    origin: string,
    limit: number,
    after: number,
    end?: number,
  ) {
    this.validatePage(limit, after);
    const through = end ??
      Number(
        this.db.prepare(
          "SELECT coalesce(max(id),0) AS last FROM private_dispatches WHERE authority=? AND origin=?",
        ).get(authority, origin)!.last,
      );
    if (!Number.isSafeInteger(through) || through < after) {
      throw Error("Invalid private cursor");
    }
    const page = this.db.prepare(
      `SELECT d.id,d.issue,d.reference FROM private_dispatches d
      JOIN private_referrals r USING(id,issue,reference)
      WHERE d.authority=? AND d.origin=? AND d.id>? AND d.id<=? AND r.confirmed IS NULL
      ORDER BY d.id LIMIT ?`,
    ).all(authority, origin, after, through, limit) as unknown as Referral[];
    return { page, through };
  }
  pending(limit = 100, after = 0) {
    this.validatePage(limit, after);
    return this.db.prepare(
      "SELECT id,issue,reference FROM private_referrals WHERE confirmed IS NULL AND id>? ORDER BY id LIMIT ?",
    ).all(after, limit) as unknown as Referral[];
  }
  receipt(issue: number) {
    return this.db.prepare(
      "SELECT id,issue,reference,authority,record,recipient,confirmed FROM private_referrals WHERE issue=? AND confirmed IS NOT NULL",
    ).get(issue);
  }
  reconcile(id: number, index: AcceptanceIndex, mode?: number) {
    if (
      !positive(id) || typeof index.authority !== "string" ||
      !/^[-a-zA-Z0-9_.:]{1,100}$/.test(index.authority)
    ) return false;
    const row = this.db.prepare(
      "SELECT issue,reference FROM private_referrals WHERE id=? AND confirmed IS NULL",
    ).get(id);
    if (!row) return false;
    const authority = index.authority;
    const proof = structuredClone(index.lookup(String(row.reference)));
    if (
      !proof || proof.authority !== authority || proof.outcome !== "accepted" ||
      proof.id !== id || proof.issue !== row.issue ||
      proof.reference !== row.reference || !positive(proof.record) ||
      !positive(proof.recipient)
    ) return false;
    return !!this.db.prepare(
      `UPDATE private_referrals SET authority=?,record=?,recipient=?,confirmed=CURRENT_TIMESTAMP
 WHERE id=? AND issue=? AND reference=? AND confirmed IS NULL
 AND EXISTS(SELECT 1 FROM jobs WHERE issue=? AND hold='security')
 AND (? IS NULL OR ((SELECT mode FROM settings)='running' AND (SELECT revision FROM mode_revision WHERE id=1)=?))
 AND ((target IS NULL AND NOT EXISTS(SELECT 1 FROM private_dispatches d WHERE d.reference=private_referrals.reference))
 OR EXISTS(SELECT 1 FROM private_dispatches d WHERE d.reference=private_referrals.reference AND d.authority=?
 AND d.id=private_referrals.id AND d.issue=private_referrals.issue AND target=json_array(d.authority,d.origin)))
 AND NOT EXISTS(SELECT 1 FROM private_referrals WHERE authority=? AND record=?)`,
    )
      .run(
        authority,
        proof.record,
        proof.recipient,
        id,
        proof.issue,
        proof.reference,
        proof.issue,
        mode ?? null,
        mode ?? null,
        authority,
        authority,
        proof.record,
      ).changes;
  }
}
// Never report individual private records or counts from a general snapshot.
export function privateHandoffsIntact(db: DatabaseSync) {
  return !db.prepare(
    `SELECT 1 FROM private_referrals r LEFT JOIN jobs j USING(issue)
 LEFT JOIN private_dispatches d USING(id,issue,reference)
 WHERE j.hold IS NOT 'security' OR r.target IS NOT (CASE WHEN d.id IS NOT NULL THEN json_array(d.authority,d.origin) END)
 OR (d.id IS NOT NULL AND r.confirmed IS NOT NULL AND r.authority IS NOT d.authority)
 OR (r.confirmed IS NULL AND (r.authority IS NOT NULL OR r.record IS NOT NULL OR r.recipient IS NOT NULL))
 OR (r.confirmed IS NOT NULL AND (r.authority IS NULL OR r.record IS NULL OR r.recipient IS NULL OR r.record<=0 OR r.recipient<=0))
 UNION ALL SELECT 1 FROM private_dispatches d LEFT JOIN private_referrals r USING(id,issue,reference) WHERE r.id IS NULL
 UNION ALL SELECT 1 FROM jobs j LEFT JOIN private_referrals r USING(issue) WHERE j.hold='security' AND r.id IS NULL
 LIMIT 1`,
  ).get();
}
