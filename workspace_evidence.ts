import type { DatabaseSync } from "node:sqlite";

// An old queue may have role sessions or investigation records but no
// explicit marker. Such evidence rules out "never-started". It cannot by
// itself authorize restoring bytes, reusing a session or starting work.
export function startEvidence(db: DatabaseSync) {
  const query = db.prepare(
    `SELECT 1 FROM workspace_starts WHERE issue=? AND attempt=?
     UNION ALL SELECT 1 FROM sessions WHERE issue=? AND attempt=?
     UNION ALL SELECT 1 FROM case_records WHERE issue=? AND attempt=? LIMIT 1`,
  );
  return (issue: number, attempt: number) =>
    !!query.get(issue, attempt, issue, attempt, issue, attempt);
}

// Cleanup may precede any evidence of a physical start, but never
// precedes the atomic association of queue, manager and working attempt.
export function currentManagedClaim(
  db: DatabaseSync,
  lineage: string,
  generation: string,
) {
  const rows = db.prepare(
    `SELECT j.issue||'/'||j.attempt AS job,c.generation,b.lineage
      FROM jobs j CROSS JOIN managed_claims c CROSS JOIN workspace_manager_binding b
      WHERE j.stage='working' AND c.outcome IS NULL AND b.id=1 LIMIT 2`,
  ).all();
  return rows.length === 1 && rows[0].lineage === lineage &&
    rows[0].job === generation && rows[0].generation === generation;
}
