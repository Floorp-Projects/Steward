import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { workspaceRecovery } from "./stop_policy.ts";
import { retirementMatches } from "./workspace_evidence.ts";
import type { Job } from "./queue.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Retirement snapshot mismatch");
}

// A later attempt replaces jobs.checkpoint and may change the failure count.
// Use the original blocked transition, never the newest job, for past attempts.
export function inspectRetirements(db: DatabaseSync) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_retirements'",
    ).get()
  ) return null;
  const claims = db.prepare(
    `SELECT b.lineage,r.digest,c.outcome FROM managed_claims c
 LEFT JOIN workspace_retirements r USING(generation)
 LEFT JOIN workspace_manager_binding b ON b.id=1 WHERE c.generation=?`,
  );
  const current = db.prepare("SELECT * FROM jobs WHERE issue=?");
  const history = db.prepare(
    "SELECT 1 FROM history WHERE issue=? AND event='blocked' AND detail=?",
  );
  const evidence = new Map<string, { hash: string; targets: Set<string> }>();
  const missing = new Set<string>();
  for (
    const row of db.prepare(
      "SELECT issue,target,payload FROM operations WHERE event='blocked'",
    ).iterate()
  ) {
    check(typeof row.payload === "string");
    const { job, detail } = JSON.parse(row.payload);
    if (job?.stage !== "blocked" || !workspaceRecovery(job.reason, job.hold)) {
      continue;
    }
    check(
      row.issue === job.issue && Number.isSafeInteger(job.attempt) &&
        job.attempt > 0,
    );
    const generation = job.issue + "/" + job.attempt;
    const claim = claims.get(generation);
    if (!claim) continue; // Unmanaged fixture.
    if (claim.digest === null) {
      missing.add(generation);
      continue;
    }
    const hash = createHash("sha256").update(row.payload).digest("hex");
    let saved = evidence.get(generation);
    if (!saved) {
      const stop = JSON.parse(detail);
      check(
        stop.stage === "blocked" && stop.checkpoint === job.checkpoint &&
          stop.reason === job.reason && (stop.hold ?? null) === job.hold &&
          history.get(job.issue, detail) && retirementMatches(db, job, claim),
      );
      const latest = current.get(job.issue) as unknown as Job;
      check(latest && latest.attempt >= job.attempt);
      if (
        latest.attempt === job.attempt && latest.stage === "blocked" &&
        workspaceRecovery(latest.reason, latest.hold)
      ) check(retirementMatches(db, latest, claim));
      saved = { hash, targets: new Set() };
      evidence.set(generation, saved);
    }
    check(
      hash === saved.hash && typeof row.target === "string" &&
        ["discord", "jira", "confluence"].includes(row.target) &&
        !saved.targets.has(row.target),
    );
    saved.targets.add(row.target);
  }
  check(
    db.prepare("SELECT count(*) AS n FROM workspace_retirements").get()?.n ===
      evidence.size,
  );
  for (
    const j of db.prepare(`SELECT j.issue,j.attempt,j.reason,j.hold FROM jobs j
    JOIN managed_claims c ON c.generation=j.issue||'/'||j.attempt WHERE j.stage='blocked'`)
      .iterate()
  ) {
    if (!workspaceRecovery(j.reason, j.hold)) continue;
    const generation = j.issue + "/" + j.attempt;
    if (!evidence.has(generation)) missing.add(generation);
  }
  for (const saved of evidence.values()) check(saved.targets.size === 3);
  return { verified: evidence.size, unconfirmed: missing.size };
}
