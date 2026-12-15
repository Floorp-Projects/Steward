import {
  branchHistory,
  priorMatches,
  recordBranch,
  validFence,
} from "./github_branch_evidence.ts";
import type { DatabaseSync } from "node:sqlite";
import type {
  BranchIntent,
  BranchPolicy,
  BranchRejection,
  BranchRetry,
} from "./github_branch.ts";
import type { Publication } from "./github_pull_request.ts";
import type { Operation } from "./outbox.ts";
function matches(intent: BranchIntent, received: BranchIntent | null) {
  return !!received && received.authority === intent.authority &&
    Object.entries(intent).every(([k, v]) =>
      received[k as keyof BranchIntent] === v
    );
}
const missingReservation = `SELECT m.operation FROM github_branch_history m
 LEFT JOIN github_branch_writes w ON m.operation=w.operation
 WHERE CASE WHEN m.state='rejected' THEN w.operation IS NOT NULL OR
 NOT EXISTS(SELECT 1 FROM github_branch_rejections r WHERE r.operation=m.operation)
 ELSE w.confirmed IS NOT (m.state='confirmed') END`;
export class BranchStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_branch_history(
      operation INTEGER PRIMARY KEY,issue INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS github_branch_by_issue ON github_branch_history(issue);
      CREATE TABLE IF NOT EXISTS github_branch_writes(
      operation INTEGER PRIMARY KEY,issue INTEGER NOT NULL,intent TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS github_branch_busy ON github_branch_writes(issue) WHERE confirmed=0;
      CREATE TABLE IF NOT EXISTS github_branch_rejections(
        seq INTEGER PRIMARY KEY,operation INTEGER NOT NULL,issue INTEGER NOT NULL,
        dispatch TEXT NOT NULL UNIQUE,fence TEXT NOT NULL,intent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS github_branch_prior ON github_branch_rejections(operation,seq);
      CREATE TRIGGER IF NOT EXISTS github_branch_retire AFTER INSERT ON github_branch_rejections
      BEGIN
        DELETE FROM github_branch_writes WHERE operation=NEW.operation AND issue=NEW.issue
          AND intent=NEW.intent AND confirmed=0;
      END;`);
  }
  reject(intent: BranchIntent, proof: BranchRejection) {
    if (
      proof.kind !== "fenced-absent" || !matches(intent, proof.intent) ||
      !validFence(proof.fence)
    ) return false;
    return recordBranch(this.db, intent.operation, () =>
      !!this.db.prepare(
        `INSERT OR IGNORE INTO github_branch_rejections(operation,issue,dispatch,fence,intent)
      SELECT operation,issue,?,?,intent FROM github_branch_writes
      WHERE operation=? AND issue=? AND confirmed=0 AND intent=?`,
      )
        .run(
          intent.key,
          proof.fence,
          intent.operation,
          intent.issue,
          JSON.stringify(intent),
        ).changes);
  }
  // Withdrawing a QA operation does not cancel a branch write in flight.
  // A replacement operation on this issue needs a consistent history too.
  private otherBranchesSettled(op: Readonly<Operation>) {
    const rows = this.db.prepare(
      `SELECT operation FROM github_branch_history WHERE issue=?
      UNION SELECT operation FROM github_branch_writes WHERE issue=?
      UNION SELECT operation FROM github_branch_rejections WHERE issue=?`,
    );
    for (const row of rows.iterate(op.issue, op.issue, op.issue)) {
      if (row.operation === op.id) continue;
      const history = this.checkedHistory(Number(row.operation));
      if (!history || (history.intent && !history.confirmed)) return false;
    }
    return true;
  }
  authorized(
    op: Readonly<Operation>,
    botId: number,
    retry?: BranchRetry,
    authority?: string,
  ) {
    return !!this.checkedHistory(op.id) && this.otherBranchesSettled(op) &&
      this.retryMatches(op, botId, retry, authority);
  }
  private retryMatches(
    op: Readonly<Operation>,
    botId: number,
    retry?: BranchRetry,
    authority?: string,
  ) {
    const prior = this.db.prepare(
      "SELECT dispatch,fence,intent FROM github_branch_rejections WHERE operation=? ORDER BY seq DESC LIMIT 1",
    ).get(op.id);
    if (!prior) return retry === undefined;
    const previous = JSON.parse(String(prior.intent));
    return prior.dispatch === retry?.key && prior.fence === retry?.fence &&
      previous.botId === botId && previous.authority === authority;
  }
  dashboardCounts() {
    const row = this.db.prepare(`SELECT
      COUNT(CASE WHEN w.confirmed=0 OR missing.operation IS NOT NULL THEN 1 END) AS checking,
      COUNT(CASE WHEN w.operation IS NULL AND missing.operation IS NULL AND o.withdrawn=0 AND o.receipt IS NULL
        AND EXISTS (SELECT 1 FROM github_branch_rejections r WHERE r.operation=o.id)
        THEN 1 END) AS rejected
      FROM operations o JOIN jobs j ON j.issue=o.issue
      LEFT JOIN github_branch_writes w ON w.operation=o.id
      LEFT JOIN (${missingReservation}) missing ON missing.operation=o.id
      WHERE o.target='github' AND o.event='qa' AND j.hold IS NOT 'security'
      AND NOT EXISTS(SELECT 1 FROM github_intake g WHERE g.issue=o.issue AND g.pending=1)`)
      .get()!;
    return {
      branchChecks: Number(row.checking),
      branchRejected: Number(row.rejected),
    };
  }
  waiting() {
    return Number(
      this.db.prepare(
        `SELECT COUNT(*) AS n FROM (SELECT operation FROM github_branch_writes WHERE confirmed=0 UNION ${missingReservation})`,
      ).get()!.n,
    );
  }
  private checkedHistory(operation: number) {
    try {
      return branchHistory(this.db, operation);
    } catch {
      return null;
    }
  }
  pending(): BranchIntent[] {
    return this.db.prepare(
      "SELECT operation FROM github_branch_writes WHERE confirmed=0 ORDER BY operation",
    ).all().flatMap((r) => {
      const history = this.checkedHistory(Number(r.operation));
      return history?.intent && !history.confirmed
        ? [Object.freeze(history.intent)]
        : [];
    });
  }
  isPending(intent: BranchIntent) {
    const history = this.checkedHistory(intent.operation);
    return !!history?.intent && !history.confirmed &&
      matches(intent, history.intent);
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
        !this.db.prepare(
          "SELECT 1 FROM github_branch_writes WHERE issue=? UNION ALL SELECT 1 FROM github_branch_rejections WHERE issue=? UNION ALL SELECT 1 FROM github_branch_history WHERE issue=? LIMIT 1",
        )
          .get(op.issue, op.issue, op.issue);
    }
    if (policy?.guarantee !== "atomic-fast-forward") return false;
    const history = this.checkedHistory(op.id);
    const intent = history?.intent;
    if (
      !intent || intent.authority !== policy.authority || !history.confirmed ||
      intent.issue !== op.issue ||
      doc.issue !== op.issue || doc.repo !== intent.repo ||
      doc.base !== intent.base ||
      doc.previousReceipt !== intent.previousReceipt ||
      doc.issueUpdatedAt !== intent.issueUpdatedAt
    ) return false;
    if (!this.otherBranchesSettled(op)) return false;
    const a = policy?.approval(op.id);
    return !!row.confirmed && intent.operation === op.id &&
      intent.botId === botId && intent.digest === doc.approvedDigest &&
      intent.sha === doc.sha &&
      !!a && a.digest === intent.digest && a.sha === intent.sha &&
      a.botId === botId && a.baseSha === intent.baseSha &&
      this.retryMatches(op, botId, a.retry, intent.authority);
  }
  reserve(
    op: Readonly<Operation>,
    intent: BranchIntent,
    revision: number,
    retry?: BranchRetry,
    approved: () => boolean = () => true,
  ) {
    if (intent.operation !== op.id || intent.issue !== op.issue) return false;
    return recordBranch(
      this.db,
      intent.operation,
      () =>
        this.otherBranchesSettled(op) && priorMatches(this.db, intent) &&
        approved() &&
        !!this.db.prepare(
          `INSERT OR IGNORE INTO github_branch_writes(operation,issue,intent)
      SELECT o.id,o.issue,? FROM operations o JOIN jobs j USING(issue)
      WHERE o.id=? AND o.issue=? AND o.payload=? AND o.generation=? AND o.tries=? AND o.tries<3
      AND o.target='github' AND o.event='qa' AND o.withdrawn=0 AND o.receipt IS NULL
      AND (o.tries=0 OR o.error='not sent') AND j.hold IS NULL AND j.sha=?
      AND j.stage IN ('qa','review') AND (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?
      AND (SELECT dispatch FROM github_branch_rejections WHERE operation=o.id ORDER BY seq DESC LIMIT 1) IS ?
      AND (SELECT fence FROM github_branch_rejections WHERE operation=o.id ORDER BY seq DESC LIMIT 1) IS ?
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
            retry?.key ?? null,
            retry?.fence ?? null,
            intent.previousReceipt,
          ).changes &&
        approved(),
    );
  }
  confirm(intent: BranchIntent, receipt: BranchIntent | null) {
    if (!matches(intent, receipt)) return false;
    return recordBranch(this.db, intent.operation, () =>
      !!this.db.prepare(
        "UPDATE github_branch_writes SET confirmed=1 WHERE operation=? AND intent=? AND confirmed=0",
      )
        .run(intent.operation, JSON.stringify(intent)).changes);
  }
}
