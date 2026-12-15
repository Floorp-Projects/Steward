import type { Operation } from "./outbox.ts";
import type { DatabaseSync } from "node:sqlite";
import type { JiraIntent, JiraReceipt } from "./jira_workflow.ts";

// Share one predicate between monitoring, dashboard and the atomic claim.
// CASE keeps JSON extraction away from interrupted or malformed records.
const version = "json_extract(receipt,'$.version')";
const unsettled = `CASE WHEN json_valid(receipt) AND json_valid(intent) THEN
  (json_extract(intent,'$.operation') IS NOT operation
   OR json_extract(intent,'$.issue') IS NOT issue
   OR json_extract(intent,'$.scope') IS NOT scope
   OR json_type(receipt,'$.event') IS NOT 'text'
   OR json_extract(receipt,'$.event') IS NOT event
   OR length(event) NOT BETWEEN 1 AND 160 OR event GLOB '*[^A-Za-z0-9._:-]*'
   OR json_type(receipt,'$.version') IS NOT 'text'
   OR length(${version}) NOT BETWEEN 1 AND 160 OR ${version} GLOB '*[^A-Za-z0-9._:-]*'
   OR CASE json_extract(receipt,'$.kind')
        WHEN 'fenced-absent' THEN 0
        WHEN 'transitioned' THEN ${version} IS json_extract(intent,'$.version')
        ELSE 1 END)
  ELSE 1 END`;

export function waitingTransitions(db: DatabaseSync) {
  return Number(
    db.prepare(
      `SELECT COUNT(*) AS n FROM jira_workflow_writes WHERE ${unsettled}`,
    ).get()!.n,
  );
}

// Progress comments and workflow mutations have different crash boundaries.
export class JiraWorkflowStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS jira_workflow_writes(
     operation INTEGER PRIMARY KEY,issue INTEGER NOT NULL,scope TEXT NOT NULL,
     intent TEXT NOT NULL,receipt TEXT,event TEXT,
     UNIQUE(scope,event));
     CREATE UNIQUE INDEX IF NOT EXISTS jira_unsure ON jira_workflow_writes(issue) WHERE receipt IS NULL;
     CREATE INDEX IF NOT EXISTS jira_review_needed ON jira_workflow_writes(issue) WHERE ${unsettled};
     CREATE INDEX IF NOT EXISTS jira_history_by_issue ON jira_workflow_writes(issue,operation);
     CREATE INDEX IF NOT EXISTS jira_progress ON operations(issue,id) WHERE target='jira' AND event!='tracking-link';`);
  }
  unresolved(scope: string) {
    return this.db.prepare(
      `SELECT issue,max(uncertain) AS uncertain FROM (
       SELECT issue,1 AS uncertain FROM jira_workflow_writes WHERE scope=? AND ${unsettled}
       UNION ALL
       SELECT issue,0 FROM jira_workflow_writes w WHERE scope=?
         AND CASE WHEN json_valid(receipt) THEN json_extract(receipt,'$.kind')='fenced-absent' ELSE 0 END
         AND NOT EXISTS(SELECT 1 FROM jira_workflow_writes newer
           WHERE newer.issue=w.issue AND newer.operation>w.operation)
      ) GROUP BY issue`,
    ).all(scope, scope);
  }
  waiting() {
    return waitingTransitions(this.db);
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
      AND NOT EXISTS(SELECT 1 FROM jira_workflow_writes w WHERE w.operation=o.id)
      AND NOT EXISTS(SELECT 1 FROM jira_workflow_writes w WHERE w.issue=o.issue AND ${unsettled})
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
  claim(
    intent: JiraIntent,
    mode: number,
    progress: Readonly<Operation>,
    current: () => boolean,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!current() || !this.reserve(intent, mode, progress) || !current()) {
        return false;
      }
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  private reserve(
    intent: JiraIntent,
    mode: number,
    progress: Readonly<Operation>,
  ) {
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO jira_workflow_writes(operation,issue,scope,intent)
      SELECT o.id,o.issue,?,? FROM operations o JOIN jobs j ON j.issue=o.issue
      WHERE o.id=? AND o.issue=? AND o.target='jira' AND o.event!='tracking-link'
      AND NOT EXISTS(SELECT 1 FROM jira_workflow_writes w WHERE w.issue=o.issue AND ${unsettled})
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
