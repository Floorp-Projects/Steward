import { publicationBound } from "./github_branch_evidence.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Operation } from "./outbox.ts";

export type PublishedDraft = Readonly<{
  key: string;
  botId: number;
  repo: string;
  issue: number;
  id: number;
  number: number | null;
  head: string;
  base: string;
  sha: string;
  title: string;
  digest: string;
  approvedDigest: string;
}>;

// Save only the immutable comparison data, never the PR body, approval
// object, internal URLs or a reusable authorization. One dispatch per try.
export class PublicationStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_publication_writes(
      operation INTEGER NOT NULL,generation INTEGER NOT NULL,tries INTEGER NOT NULL,
      intent TEXT NOT NULL,PRIMARY KEY(operation,generation,tries));`);
  }
  save(op: Readonly<Operation>, intent: PublishedDraft) {
    if (op.target !== "github" || op.event !== "qa" || !op.uncertain) {
      return false;
    }
    if (!publicationBound(this.db, op.id, intent)) return false;
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO github_publication_writes
      SELECT id,generation,tries,? FROM operations WHERE id=? AND generation=? AND tries=?
       AND target='github' AND event='qa' AND issue=? AND payload=? AND withdrawn=0
       AND receipt IS NULL AND error='delivery uncertain'`,
    ).run(
      JSON.stringify(intent),
      op.id,
      op.generation,
      op.tries,
      op.issue,
      op.payload,
    ).changes;
  }
  // Bind the number read back from GitHub before acknowledging the queue.
  // A concurrent replacement or a different generation cannot inherit it.
  pin(op: Readonly<Operation>, intent: PublishedDraft, number: number) {
    if (
      !Number.isSafeInteger(number) || number <= 0 ||
      (intent.number !== null && intent.number !== number) ||
      op.target !== "github" || op.event !== "qa" || !op.uncertain ||
      !publicationBound(this.db, op.id, intent)
    ) return false;
    const bound = JSON.stringify({ ...intent, number });
    return this.db.prepare(`UPDATE github_publication_writes SET intent=?
      WHERE operation=? AND generation=? AND tries=? AND intent IN (?,?)
      AND EXISTS(SELECT 1 FROM operations o WHERE o.id=github_publication_writes.operation
       AND o.generation=github_publication_writes.generation AND o.tries=github_publication_writes.tries
       AND o.issue=? AND o.payload=? AND o.target='github' AND o.event='qa'
       AND o.receipt IS NULL AND o.error='delivery uncertain')`)
      .run(
        bound,
        op.id,
        op.generation,
        op.tries,
        JSON.stringify(intent),
        bound,
        op.issue,
        op.payload,
      ).changes === 1;
  }
  saved(op: Readonly<Operation>): PublishedDraft | undefined {
    if (op.target !== "github" || op.event !== "qa" || !op.uncertain) return;
    const row = this.db.prepare(
      `SELECT w.intent FROM github_publication_writes w JOIN operations o
       ON o.id=w.operation AND o.generation=w.generation AND o.tries=w.tries
       WHERE o.id=? AND o.generation=? AND o.tries=? AND o.issue=? AND o.payload=?
       AND o.target='github' AND o.event='qa' AND o.receipt IS NULL
       AND o.error='delivery uncertain'`,
    ).get(op.id, op.generation, op.tries, op.issue, op.payload);
    if (row) {
      const intent = JSON.parse(String(row.intent));
      if (!publicationBound(this.db, op.id, intent)) {
        throw Error("Unverified draft approval");
      }
      return intent;
    }
  }
}
