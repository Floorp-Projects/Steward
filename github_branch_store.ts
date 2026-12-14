import type { DatabaseSync } from "node:sqlite";
import type { BranchIntent, BranchPolicy } from "./github_branch.ts";
import type { Publication } from "./github_pull_request.ts";
import type { Operation } from "./outbox.ts";
export class BranchStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_branch_writes(
      operation INTEGER PRIMARY KEY,issue INTEGER NOT NULL,intent TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS github_branch_busy ON github_branch_writes(issue) WHERE confirmed=0;`);
  }
  waiting() {
    return Number(
      this.db.prepare(
        "SELECT COUNT(*) AS n FROM github_branch_writes WHERE confirmed=0",
      ).get()!.n,
    );
  }
  pending(): BranchIntent[] {
    return this.db.prepare(
      "SELECT intent FROM github_branch_writes WHERE confirmed=0 ORDER BY operation",
    ).all().map((r) => Object.freeze(JSON.parse(String(r.intent))));
  }
  reserved(op: Readonly<Operation>) {
    return !!this.db.prepare(
      "SELECT 1 FROM github_branch_writes WHERE operation=? OR (issue=? AND confirmed=0)",
    ).get(op.id, op.issue);
  }
  ready(
    op: Readonly<Operation>,
    doc: Publication,
    botId: number,
    policy?: BranchPolicy,
  ) {
    const row = this.db.prepare(
      "SELECT intent,confirmed FROM github_branch_writes WHERE operation=? OR (issue=? AND confirmed=0) ORDER BY confirmed LIMIT 1",
    ).get(op.id, op.issue);
    if (!row) {
      return !policy &&
        !this.db.prepare("SELECT 1 FROM github_branch_writes WHERE issue=?")
          .get(op.issue);
    }
    if (policy?.guarantee !== "atomic-fast-forward") return false;
    const intent: BranchIntent = JSON.parse(String(row.intent));
    const a = policy?.approval(op.id);
    return !!row.confirmed && intent.operation === op.id &&
      intent.botId === botId && intent.digest === doc.approvedDigest &&
      intent.sha === doc.sha &&
      !!a && a.digest === intent.digest && a.sha === intent.sha &&
      a.botId === botId && a.baseSha === intent.baseSha;
  }
  reserve(op: Readonly<Operation>, intent: BranchIntent, revision: number) {
    if (intent.previousReceipt !== null) {
      const prior = JSON.parse(intent.previousReceipt);
      const row = this.db.prepare(
        `SELECT w.intent FROM operations o JOIN github_publication_writes w
        ON o.id=w.operation AND o.generation=w.generation AND o.tries=w.tries
        WHERE o.issue=? AND o.id=? AND o.receipt=? AND o.target='github' AND o.event='qa'`,
      )
        .get(op.issue, prior.id, intent.previousReceipt);
      if (!row) return false;
      const saved = JSON.parse(String(row.intent));
      if (
        saved.botId !== intent.botId || saved.sha !== intent.expected ||
        saved.head !== intent.head ||
        saved.repo !== intent.repo || saved.issue !== op.issue ||
        saved.id !== prior.id ||
        saved.base !== intent.base || saved.digest !== prior.digest ||
        (saved.number !== null && saved.number !== prior.number)
      ) return false;
    }
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO github_branch_writes(operation,issue,intent)
      SELECT o.id,o.issue,? FROM operations o JOIN jobs j USING(issue)
      WHERE o.id=? AND o.issue=? AND o.payload=? AND o.generation=? AND o.tries=? AND o.tries<3
      AND o.target='github' AND o.event='qa' AND o.withdrawn=0 AND o.receipt IS NULL
      AND (o.tries=0 OR o.error='not sent') AND j.hold IS NULL AND j.sha=?
      AND j.stage IN ('qa','review') AND (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?
      AND NOT EXISTS (SELECT 1 FROM github_intake g WHERE g.issue=o.issue AND g.pending=1)
      AND (SELECT receipt FROM operations WHERE target='github' AND event='qa' AND issue=o.issue
           AND receipt IS NOT NULL ORDER BY id DESC LIMIT 1) IS ?
      AND NOT EXISTS (SELECT 1 FROM operations p WHERE p.target='github' AND p.issue=o.issue AND p.id<o.id
           AND p.receipt IS NULL AND (p.withdrawn=0 OR (p.tries>0 AND p.error IS NOT 'not sent')))`,
    )
      .run(
        JSON.stringify(intent),
        op.id,
        op.issue,
        op.payload,
        op.generation,
        op.tries,
        intent.sha,
        revision,
        intent.previousReceipt,
      ).changes;
  }
  confirm(intent: BranchIntent, receipt: BranchIntent | null) {
    if (
      !receipt ||
      !Object.entries(intent).every(([k, v]) =>
        receipt[k as keyof BranchIntent] === v
      )
    ) return false;
    return !!this.db.prepare(
      "UPDATE github_branch_writes SET confirmed=1 WHERE operation=? AND intent=? AND confirmed=0",
    )
      .run(intent.operation, JSON.stringify(intent)).changes;
  }
}
