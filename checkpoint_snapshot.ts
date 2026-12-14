import type { DatabaseSync } from "node:sqlite";
import { checkpointReference } from "./checkpoints.ts";
import { type Copy, inspectPair } from "./snapshot.ts";
import { checkedChange } from "./workspace_handoff.ts";
import { validGeneration } from "./workspace_manager.ts";

// Managed implementation changes only. A stored object without a queue
// publication may be a failed commit or a newer backup. Never relink it.
async function compare(q: DatabaseSync, c: DatabaseSync) {
  const lineage = q.prepare(
    "SELECT lineage FROM workspace_manager_binding WHERE id=1",
  ).get()?.lineage;
  if (typeof lineage !== "string" || !/^[a-f0-9-]{36}$/.test(lineage)) {
    return null;
  }
  const rows = q.prepare(
    `SELECT p.*,j.stage,j.attempt AS latest,m.outcome,r.actor,r.detail,b.record
 FROM published_changes p JOIN jobs j USING(issue)
 JOIN managed_claims m ON m.generation=p.issue||'/'||p.attempt
 JOIN workspace_starts w ON w.issue=p.issue AND w.attempt=p.attempt
 JOIN role_observations r ON r.issue=p.issue AND r.attempt=p.attempt AND r.role='implement' AND r.session=p.session
 JOIN case_records b ON b.issue=p.issue AND b.attempt=p.attempt AND b.kind='baseline'`,
  );
  const stored = c.prepare(
    "SELECT ref,bytes FROM checkpoints WHERE issue=? AND attempt=? AND role='implement'",
  );
  let published = 0;
  for (const row of rows.iterate()) {
    const issue = Number(row.issue),
      attempt = Number(row.attempt),
      source = issue + "/" + attempt;
    if (
      !validGeneration(source) || attempt > Number(row.latest) ||
      row.outcome !==
        (row.stage === "working" && row.latest === attempt ? null : "exited")
    ) return null;
    const observation = JSON.parse(String(row.detail));
    if (
      observation.role !== "implement" || observation.session !== row.session ||
      observation.actor !== row.actor ||
      observation.outcome !== "changed" ||
      JSON.parse(String(row.record)).reproduced !== true
    ) return null;
    const data = stored.get(issue, attempt);
    if (!data || data.ref !== row.ref || !(data.bytes instanceof Uint8Array)) {
      return null;
    }
    const packed = new Uint8Array(data.bytes);
    if (
      await checkpointReference(issue, attempt, "implement", packed) !== row.ref
    ) return null;
    await checkedChange(packed, packed.length, {
      source,
      lineage,
      sha: observation.sha,
      author: observation.actor,
      decisionId: observation.decisionId,
    });
    published++;
  }
  if (
    q.prepare("SELECT count(*) AS n FROM published_changes").get()?.n !==
      published
  ) return null;
  // A stopped job must point to its latest published change. The publication
  // can precede prepareStop in a live generation, so inspect its plan as well.
  const latest = q.prepare(
    "SELECT ref,attempt,session FROM published_changes WHERE issue=? ORDER BY attempt DESC LIMIT 1",
  );
  let current = 0, awaitingStop = 0;
  for (
    const job of q.prepare(
      `SELECT j.issue,j.attempt,j.checkpoint,j.stage,s.ref,s.session,s.attempt AS sessionAttempt,t.plan,w.issue AS started,m.outcome,m.generation
 FROM jobs j LEFT JOIN sessions s ON s.issue=j.issue AND s.role='implement'
 LEFT JOIN workspace_starts w ON w.issue=j.issue AND w.attempt=s.attempt
 LEFT JOIN managed_claims m ON m.generation=j.issue||'/'||s.attempt
 LEFT JOIN stops t ON t.issue=j.issue AND t.attempt=j.attempt
 WHERE j.checkpoint LIKE 'checkpoint/%' OR s.ref LIKE 'checkpoint/%'
 OR EXISTS(SELECT 1 FROM published_changes p WHERE p.issue=j.issue)`,
    ).iterate()
  ) {
    const link = latest.get(job.issue);
    if (
      !link || link.ref !== job.ref || job.started !== job.issue ||
      !job.generation ||
      job.outcome !==
        (job.stage === "working" && job.sessionAttempt === job.attempt
          ? null
          : "exited") ||
      (link.attempt === job.sessionAttempt && link.session !== job.session) ||
      Number(link.attempt) > Number(job.sessionAttempt) ||
      Number(job.sessionAttempt) > Number(job.attempt)
    ) return null;
    if (job.stage === "working" && link.attempt === job.attempt) {
      if (job.plan !== null && JSON.parse(String(job.plan)).ref !== link.ref) {
        return null;
      }
      awaitingStop++;
    } else if (job.checkpoint !== link.ref) return null;
    current++;
  }
  const total = Number(
    c.prepare("SELECT count(*) AS n FROM checkpoints WHERE role='implement'")
      .get()?.n,
  );
  return {
    releaseAllowed: false as const,
    published,
    current,
    awaitingStop,
    unlinked: total - published,
  };
}
export function inspectCheckpoints(queue: Copy, changes: Copy) {
  return inspectPair(queue, changes, compare);
}
if (import.meta.main) {
  const [path, digest, changes, hash] = Deno.args;
  const result = Deno.args.length === 4
    ? await inspectCheckpoints({ path, digest }, {
      path: changes,
      digest: hash,
    })
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Checkpoint snapshots unverified. Keep workers stopped.");
    Deno.exitCode = 1;
  }
}
