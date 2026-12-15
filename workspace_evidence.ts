import { workspaceRecovery } from "./stop_policy.ts";
import { createHash } from "node:crypto";
import type { Job, Queue } from "./queue.ts";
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
function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// The release transaction is the only writer. Never infer a reviewable
// retirement from the current inventory or backfill old blocked jobs.
export function retirementDigest(job: Job, lineage: string, outcome: string) {
  return digest(
    job.issue,
    job.attempt,
    lineage,
    outcome,
    job.reason,
    job.checkpoint,
    job.failures,
    job.sha,
  );
}
// undefined is a clean first start. null is a broken chain, never a fresh start.
export function restoreSource(q: Queue, job: Job, lineage: string) {
  const { issue, attempt } = job;
  const session = q.sessionPointer(issue, "implement");
  const published = q.latestChange(issue);
  if (!session) {
    return published === undefined && !job.sha &&
        !job.checkpoint?.startsWith("checkpoint/")
      ? undefined
      : null;
  }
  if (
    !published || session.ref !== job.checkpoint ||
    published.ref !== session.ref ||
    session.attempt >= attempt ||
    !q.managedWorkspace(
      { issue, attempt: published.attempt },
      lineage,
      "exited",
    ) ||
    !(published.attempt === session.attempt
      ? published.session === session.session
      : published.attempt < session.attempt &&
        q.managedWorkspace(
          { issue, attempt: session.attempt },
          lineage,
          "exited",
        ))
  ) return null;
  return published;
}
export function retirementMatches(
  db: DatabaseSync,
  job: Job,
  row: Record<string, unknown>,
) {
  const kind = workspaceRecovery(job.reason, job.hold);
  if (
    !kind || typeof row.lineage !== "string" ||
    (row.outcome !== "exited" && row.outcome !== "never-started") ||
    row.digest !== retirementDigest(job, row.lineage, row.outcome)
  ) return;
  if (row.outcome === "never-started") {
    if (
      (kind !== "lost" && kind !== "start") ||
      startEvidence(db)(job.issue, job.attempt)
    ) return;
  } else if (
    !db.prepare("SELECT 1 FROM workspace_starts WHERE issue=? AND attempt=?")
      .get(job.issue, job.attempt)
  ) return;
  return { kind, lineage: row.lineage, outcome: row.outcome } as const;
}

export function retirementReview(
  q: Queue,
  db: DatabaseSync,
  job: Job,
  revision: number,
  modeRevision: number,
) {
  const row = db.prepare(
    `SELECT b.lineage,c.outcome,r.digest FROM workspace_retirements r
 JOIN managed_claims c USING(generation) CROSS JOIN workspace_manager_binding b
 WHERE b.id=1 AND r.generation=?`,
  ).get(job.issue + "/" + job.attempt);
  if (!row) return;
  const proof = retirementMatches(db, job, row);
  if (!proof) return;
  const { kind, lineage, outcome } = proof;
  if (kind === "restore") {
    // A requeue permits another check, never installation of the change.
    try {
      const source = restoreSource(q, job, lineage);
      if (!source) return;
      return {
        source: digest(row.digest, revision, modeRevision, source),
        outcome,
        kind,
      } as const;
    } catch {
      return;
    }
  }
  return {
    source: digest(row.digest, revision, modeRevision),
    outcome,
    kind,
  } as const;
}
