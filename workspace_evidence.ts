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
