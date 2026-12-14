import type { DatabaseSync } from "node:sqlite";

type Referral = { id: number; issue: number; reference: string };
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
 CREATE INDEX IF NOT EXISTS awaiting_private_acceptance ON private_referrals(id) WHERE confirmed IS NULL;
 CREATE TRIGGER IF NOT EXISTS private_insert AFTER INSERT ON jobs WHEN NEW.hold='security'
 BEGIN INSERT INTO private_referrals(issue) VALUES(NEW.issue) ON CONFLICT(issue) DO NOTHING; END;
 CREATE TRIGGER IF NOT EXISTS private_update AFTER UPDATE OF hold ON jobs WHEN NEW.hold='security'
 BEGIN INSERT INTO private_referrals(issue) VALUES(NEW.issue) ON CONFLICT(issue) DO NOTHING; END;
 INSERT INTO private_referrals(issue) SELECT issue FROM jobs WHERE hold='security'
 ON CONFLICT(issue) DO NOTHING;`);
  }
  pending(limit = 100, after = 0) {
    if (
      !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(after) || after < 0
    ) throw Error("Invalid page");
    return this.db.prepare(
      "SELECT id,issue,reference FROM private_referrals WHERE confirmed IS NULL AND id>? ORDER BY id LIMIT ?",
    ).all(after, limit) as unknown as Referral[];
  }
  receipt(issue: number) {
    return this.db.prepare(
      "SELECT id,issue,reference,authority,record,recipient,confirmed FROM private_referrals WHERE issue=? AND confirmed IS NOT NULL",
    ).get(issue);
  }
  reconcile(id: number, index: AcceptanceIndex) {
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
        authority,
        proof.record,
      ).changes;
  }
}
