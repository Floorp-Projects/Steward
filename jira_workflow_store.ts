import type { Operation } from "./outbox.ts";
import type { DatabaseSync } from "node:sqlite";
import type { JiraIntent, JiraReceipt } from "./jira_workflow.ts";

// Progress comments and workflow mutations have different crash boundaries.
export class JiraWorkflowStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS jira_workflow_writes(
     operation INTEGER PRIMARY KEY,issue INTEGER NOT NULL,scope TEXT NOT NULL,
     intent TEXT NOT NULL,receipt TEXT,event TEXT,
     UNIQUE(scope,event));
     CREATE UNIQUE INDEX IF NOT EXISTS jira_unsure ON jira_workflow_writes(issue) WHERE receipt IS NULL;
     CREATE INDEX IF NOT EXISTS jira_progress ON operations(issue,id) WHERE target='jira' AND event!='tracking-link';`);
  }
  unresolved(scope: string) {
    return this.db.prepare(
      `SELECT issue, NOT json_valid(receipt) OR receipt IS NULL AS uncertain FROM jira_workflow_writes w
      WHERE scope=? AND CASE WHEN json_valid(receipt) THEN json_extract(receipt,'$.kind')='fenced-absent' ELSE 1 END
      AND NOT EXISTS (SELECT 1 FROM jira_workflow_writes newer
        WHERE newer.issue=w.issue AND newer.operation>w.operation)
    `,
    ).all(scope);
  }
  waiting() {
    return Number(
      this.db.prepare(
        "SELECT COUNT(*) AS n FROM jira_workflow_writes WHERE receipt IS NULL",
      ).get()!.n,
    );
  }
  pending(scope: string): JiraIntent[] {
    return this.db.prepare(
      "SELECT operation,issue,intent FROM jira_workflow_writes WHERE scope=? AND receipt IS NULL AND event IS NULL ORDER BY operation",
    )
      .all(scope).flatMap((r) => {
        try {
          const intent: JiraIntent = JSON.parse(String(r.intent));
          if (
            intent.operation === r.operation && intent.issue === r.issue &&
            intent.scope === scope
          ) return [Object.freeze(intent)];
        } catch {
          /* Keep unparseable reservations unresolved without blocking unrelated lookups. */
        }
        return [];
      });
  }
  // Consider only the newest non-link event. Never replay historical stages.
  candidates() {
    return this.db.prepare(`SELECT o.issue,o.id,o.receipt,j.stage,
      (SELECT MAX(id) FROM history WHERE issue=o.issue) AS revision
      FROM operations o JOIN jobs j ON j.issue=o.issue
      WHERE o.target='jira' AND o.event!='tracking-link' AND o.receipt IS NOT NULL AND o.withdrawn=0
      AND j.hold IS NOT 'security' AND CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.job.stage')=j.stage ELSE 0 END
      AND NOT EXISTS(SELECT 1 FROM github_intake g WHERE g.issue=o.issue AND g.pending=1)
      AND NOT EXISTS(SELECT 1 FROM operations p WHERE p.issue=o.issue AND p.target='jira' AND p.event!='tracking-link' AND p.id>o.id)
      AND NOT EXISTS(SELECT 1 FROM jira_workflow_writes w WHERE w.operation=o.id OR (w.issue=o.issue AND w.receipt IS NULL))
      ORDER BY o.id`).all();
  }
  progress(intent: JiraIntent) {
    const row = this.db.prepare(
      `SELECT id,issue,target,event,payload,tries,generation FROM operations
       WHERE issue=? AND id=? AND target='jira' AND event!='tracking-link'
       AND withdrawn=0 AND receipt=? AND error IS NULL
       AND typeof(tries)='integer' AND tries BETWEEN 1 AND 9007199254740991
       AND typeof(generation)='integer' AND generation BETWEEN 0 AND 9007199254740991
       AND json_extract(payload,'$.job.stage')=?
       AND EXISTS(SELECT 1 FROM history WHERE id=? AND issue=operations.issue)`,
    ).get(
      intent.issue,
      intent.operation,
      intent.receipt,
      intent.stage,
      intent.revision,
    );
    return row ? { ...row, uncertain: false } as unknown as Operation : null;
  }
  claim(intent: JiraIntent, mode: number, progress: Readonly<Operation>) {
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO jira_workflow_writes(operation,issue,scope,intent)
      SELECT o.id,o.issue,?,? FROM operations o JOIN jobs j ON j.issue=o.issue
      WHERE o.id=? AND o.issue=? AND o.target='jira' AND o.event!='tracking-link'
      AND o.withdrawn=0 AND o.receipt=? AND j.stage=? AND j.hold IS NOT 'security'
      AND o.event=? AND o.payload=? AND o.tries=? AND o.generation=? AND o.error IS NULL
      AND json_extract(o.payload,'$.job.stage')=j.stage
      AND (SELECT MAX(id) FROM history WHERE issue=o.issue)=?
      AND (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?
      AND NOT EXISTS(SELECT 1 FROM github_intake g WHERE g.issue=o.issue AND g.pending=1)
      AND NOT EXISTS(SELECT 1 FROM operations p WHERE p.issue=o.issue AND p.target='jira' AND p.event!='tracking-link' AND p.id>o.id)`,
    )
      .run(
        intent.scope,
        JSON.stringify(intent),
        intent.operation,
        intent.issue,
        intent.receipt,
        intent.stage,
        progress.event,
        progress.payload,
        progress.tries,
        progress.generation,
        intent.revision,
        mode,
      ).changes;
  }
  confirm(
    intent: JiraIntent,
    receipt: JiraReceipt,
    progress: Readonly<Operation>,
  ) {
    return !!this.db.prepare(`UPDATE jira_workflow_writes SET receipt=?,event=?
     WHERE operation=? AND intent=? AND issue=? AND scope=? AND receipt IS NULL AND event IS NULL
     AND EXISTS(SELECT 1 FROM operations o WHERE o.id=jira_workflow_writes.operation
       AND o.issue=jira_workflow_writes.issue AND o.target='jira' AND o.event=? AND o.payload=?
       AND o.tries=? AND o.generation=? AND o.error IS NULL AND o.withdrawn=0 AND o.receipt=?)`)
      .run(
        JSON.stringify({
          kind: receipt.kind,
          event: receipt.event,
          version: receipt.version,
        }),
        receipt.event,
        intent.operation,
        JSON.stringify(intent),
        intent.issue,
        intent.scope,
        progress.event,
        progress.payload,
        progress.tries,
        progress.generation,
        intent.receipt,
      ).changes;
  }
}
