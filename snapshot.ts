import { waitingTransitions } from "./jira_workflow_store.ts";
import { inspectIssueTransitions } from "./github_transition_snapshot.ts";
import { privateHandoffsIntact } from "./private_handoff.ts";
import { inspectPriorities } from "./priority_evidence.ts";
import { inspectDeliveryReviews } from "./delivery_review.ts";
import { inspectRetirements } from "./retirement_snapshot.ts";
import { inspectHours } from "./dashboard_hours.ts";
import { inspectBranches } from "./github_branch_evidence.ts";
import { startEvidence } from "./workspace_evidence.ts";
import { validProfile } from "./workspace_manager.ts";
import { inspectEarlyFollowups } from "./github_followups.ts";
import { inspectProgress } from "./service_progress.ts";
import { DatabaseSync } from "node:sqlite";
import { snapshotDigest } from "./snapshot_digest.ts";
export { regularFileDigest, snapshotDigest } from "./snapshot_digest.ts";

export type Copy = { path: string; digest: string };
export function verified(db: DatabaseSync) {
  db.exec("PRAGMA query_only=ON; BEGIN");
  return db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check ===
      "ok" && !db.prepare("PRAGMA foreign_key_check").get();
}
export async function inspectPair<T>(
  queue: Copy,
  delivery: Copy,
  compare: (
    queue: DatabaseSync,
    peer: DatabaseSync,
  ) => T | null | Promise<T | null>,
) {
  const matches = () =>
    [queue, delivery].every((c) =>
      /^sha256:[a-f0-9]{64}$/.test(c.digest) &&
      snapshotDigest(c.path) === c.digest
    );
  try {
    if (!matches()) return null;
    const q = new DatabaseSync(queue.path, { readOnly: true });
    try {
      const d = new DatabaseSync(delivery.path, { readOnly: true });
      try {
        if (!verified(q) || !verified(d)) return null;
        const result = await compare(q, d);
        return matches() ? result : null;
      } finally {
        d.close();
      }
    } finally {
      q.close();
    }
  } catch {
    return null;
  }
}

// A transport copy can carry a hold even when the manager ledger was
// still locked at shutdown. Never replay its frames in a restored service.
function clearChannel(copy: Copy, lineage: string) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(copy.digest) ||
    snapshotDigest(copy.path) !== copy.digest
  ) return false;
  const channel = new DatabaseSync(copy.path, { readOnly: true });
  try {
    if (!verified(channel)) return false;
    const identity = channel.prepare("SELECT id,lineage FROM channel_identity")
      .all();
    return identity.length === 1 && identity[0].id === 1 &&
      identity[0].lineage === lineage &&
      !channel.prepare("SELECT id,lineage FROM channel_inventory_hold LIMIT 1")
        .get() &&
      !channel.prepare(
        "SELECT slot,id,phase,deadline,length(request),length(response) FROM channel_frame LIMIT 1",
      ).get() &&
      snapshotDigest(copy.path) === copy.digest;
  } finally {
    channel.close();
  }
}

// Compare every managed generation in both directions without attaching
// either database to a running Queue. Matching records cannot prove that
// storage and runtime still agree, or that the two copies are recent.
function managerSummary(q: DatabaseSync, copy: Copy, channel?: Copy) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(copy.digest) ||
    snapshotDigest(copy.path) !== copy.digest
  ) return null;
  const m = new DatabaseSync(copy.path, { readOnly: true });
  try {
    if (!verified(m)) return null;
    const lineage = q.prepare(
      "SELECT lineage FROM workspace_manager_binding WHERE id=1",
    ).get()?.lineage;
    const manager = m.prepare(
      "SELECT * FROM manager_identity WHERE id=1",
    ).get();
    if (
      typeof lineage !== "string" || !/^[a-f0-9-]{36}$/.test(lineage) ||
      manager?.lineage !== lineage ||
      ("untracked" in manager && manager.untracked !== 0) ||
      typeof manager.profile !== "string" ||
      !validProfile(JSON.parse(manager.profile))
    ) return null;
    const active = q.prepare(
      "SELECT issue||'/'||attempt AS generation FROM jobs WHERE stage='working'",
    ).all();
    if (active.length > 1) return null;
    const hasRevision = m.prepare("PRAGMA table_info(manager_slots)").all()
      .some((c) => c.name === "retirement_revision");
    const lookup = m.prepare(
      `SELECT phase,outcome,observed,revoked,contradiction,elapsed,restriction,profile_mismatch,measurement_pending,
       ${
        hasRevision ? "retirement_revision" : "0"
      } AS revision FROM manager_slots WHERE generation=?`,
    );
    const claims = q.prepare(
      "SELECT generation,outcome FROM managed_claims ORDER BY generation",
    );
    const seen = startEvidence(q);
    const job = q.prepare("SELECT attempt FROM jobs WHERE issue=?");
    let retired = 0, pending = 0, unapplied = 0, retiring = 0, restricted = 0;
    for (const claim of claims.iterate()) {
      const gen = claim.generation;
      if (typeof gen !== "string" || !/^\d+\/\d+$/.test(gen)) return null;
      const [issue, attempt] = gen.split("/").map(Number);
      if (
        !Number.isSafeInteger(issue) || !Number.isSafeInteger(attempt) ||
        issue <= 0 || attempt <= 0 || gen !== issue + "/" + attempt ||
        !(Number(job.get(issue)?.attempt) >= attempt)
      ) return null;
      const slot = lookup.get(gen);
      if (
        !slot || slot.contradiction !== 0 ||
        typeof slot.revision !== "number" ||
        !Number.isSafeInteger(slot.revision) || slot.revision < 0 ||
        (slot.revision > 0 &&
          (slot.observed !== 1 ||
            (slot.phase !== "retiring" && slot.phase !== "retired"))) ||
        (slot.observed !== 0 && slot.observed !== 1) ||
        (slot.revoked !== 0 && slot.revoked !== 1) ||
        (slot.phase === "fenced" && slot.revoked !== 1) ||
        (slot.observed === 0 &&
          (slot.phase === "live" || seen(issue, attempt))) ||
        (slot.profile_mismatch !== 0 && slot.profile_mismatch !== 1) ||
        (slot.measurement_pending !== 0 && slot.measurement_pending !== 1) ||
        ((slot.profile_mismatch === 1 || slot.measurement_pending === 1) &&
          slot.observed !== 1) ||
        typeof slot.elapsed !== "number" || !Number.isFinite(slot.elapsed) ||
        slot.elapsed < 0 ||
        (slot.restriction !== null &&
          !["legacy", "network", "resource", "clock"].includes(
            String(slot.restriction),
          )) ||
        (slot.observed !== 1 &&
          (slot.elapsed > 0 ||
            (slot.restriction !== null && slot.restriction !== "legacy"))) ||
        !["creating", "live", "fenced", "retiring", "retired"].includes(
          String(slot.phase),
        )
      ) return null;
      if (slot.phase === "retired") {
        if (
          (slot.outcome !== "exited" && slot.outcome !== "never-started") ||
          slot.observed !== Number(slot.outcome === "exited")
        ) return null;
      } else if (slot.outcome !== null) return null;
      if (claim.outcome === null) {
        if (active[0]?.generation !== gen) return null;
        if (slot.phase === "retiring") retiring++;
        if (slot.phase === "retired") unapplied++;
        else if (
          slot.revoked === 1 || slot.restriction !== null ||
          slot.profile_mismatch === 1 ||
          slot.measurement_pending === 1
        ) {
          restricted++;
        }
        pending++;
      } else {
        if (slot.phase !== "retired" || slot.outcome !== claim.outcome) {
          return null;
        }
        retired++;
      }
    }
    if (
      pending !== active.length ||
      m.prepare("SELECT count(*) AS n FROM manager_slots").get()?.n !==
        retired + pending ||
      (channel && !clearChannel(channel, lineage)) ||
      snapshotDigest(copy.path) !== copy.digest
    ) return null;
    return {
      retired,
      pending,
      unapplied,
      retiring,
      restricted,
      ...(channel ? { channelChecked: true } : {}),
    };
  } finally {
    m.close();
  }
}

// A valid truncated listing can leave a known total above the number of
// identified runs. Report this hold separately from broken ledger references.
function workflowSummary(db: DatabaseSync) {
  const invalid = (column: string) =>
    `(typeof(${column})<>'integer' OR ${column} NOT BETWEEN 1 AND 9007199254740991)`;
  const invalidRun = ["repository", "workflow", "pr", "run", "attempt"].map(
    invalid,
  ).join(" OR ");
  if (
    db.prepare(`SELECT 1 FROM workflow_attempts a WHERE ${invalidRun}
    OR typeof(sha)<>'text' OR length(sha)<>40 OR sha GLOB '*[^0-9a-f]*'
    OR NOT EXISTS(SELECT 1 FROM workflow_run_counts c WHERE c.repository=a.repository
      AND c.workflow=a.workflow AND c.pr=a.pr AND c.sha=a.sha) LIMIT 1`).get()
  ) {
    throw Error("Incomplete workflow identity");
  }
  const totals = db.prepare(`SELECT SUM(n) AS runs,
      COUNT(*) FILTER(WHERE n<total) AS partial,
      COUNT(*) FILTER(WHERE n=0 OR ${invalid("total")}) AS broken
    FROM (SELECT c.total,count(a.run) AS n FROM workflow_run_counts c
      LEFT JOIN workflow_attempts a USING(repository,workflow,pr,sha)
      GROUP BY c.repository,c.workflow,c.pr,c.sha)`).get()!;
  if (totals.broken) throw Error("Orphaned workflow totals");
  const failures = db.prepare(`SELECT count(*) AS recorded,
    count(*) FILTER(WHERE a.attempt=f.attempt) AS current,
    count(*) FILTER(WHERE a.attempt IS NULL OR f.attempt>a.attempt OR ${
    invalid("f.attempt")
  }) AS broken
    FROM workflow_nonpassing f LEFT JOIN workflow_attempts a USING(repository,workflow,pr,sha,run)`)
    .get()!;
  if (failures.broken) throw Error("Orphaned workflow outcome");
  return {
    runs: Number(totals.runs ?? 0),
    partialListings: Number(totals.partial),
    nonpassing: Number(failures.current),
    recordedNonpassing: Number(failures.recorded),
  };
}

// Never start Queue, run schema migrations, consume a command, expose case
// contents or infer non-delivery from a point-in-time backup.
export function inspectSnapshot(
  path: string,
  expected: string,
  manager?: Copy,
  channel?: Copy,
) {
  try {
    if (channel && !manager) return null;
    if (
      !/^sha256:[a-f0-9]{64}$/.test(expected) ||
      snapshotDigest(path) !== expected
    ) return null;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!verified(db) || !privateHandoffsIntact(db)) return null;
      const workflows = workflowSummary(db);
      const branches = inspectBranches(db);
      const issueTransitions = inspectIssueTransitions(db);
      const partialSweeps = inspectProgress(db);
      const priorityReviews = inspectPriorities(db);
      const weeklyTotals = inspectHours(db);
      const deliveryRetries = inspectDeliveryReviews(db);
      const jiraTransitions = waitingTransitions(db);
      const retirements = inspectRetirements(db);
      const earlyFollowups = inspectEarlyFollowups(db);
      const workspaces = manager
        ? managerSummary(db, manager, channel)
        : undefined;
      if (workspaces === null) return null;
      const row = db.prepare(`SELECT
        (SELECT COUNT(*) FROM jobs WHERE stage='working') AS working,
        COUNT(*) AS outstanding,
        COUNT(CASE WHEN tries>0 AND error IS NOT 'not sent' THEN 1 END) AS uncertain
        FROM operations WHERE receipt IS NULL AND
        (withdrawn=0 OR (tries>0 AND error IS NOT 'not sent'))`).get()!;
      if (snapshotDigest(path) !== expected) return null;
      return {
        releaseAllowed: false as const,
        workflows,
        priorityReviews,
        weeklyTotals,
        deliveryRetries,
        retirements,
        partialSweeps,
        earlyFollowups,
        ...(workspaces ? { workspaces } : {}),
        working: Number(row.working),
        branchChecks: branches.pending,
        branchConfirmed: branches.confirmed,
        branchRejections: branches.rejected,
        issueTransitions,
        jiraTransitions,
        outstanding: Number(row.outstanding),
        uncertain: Number(row.uncertain),
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [path, digest, manager, managerHash, channel, channelHash] = Deno.args;
  const result = Deno.args.length === 2
    ? inspectSnapshot(path, digest)
    : Deno.args.length === 6
    ? inspectSnapshot(path, digest, { path: manager, digest: managerHash }, {
      path: channel,
      digest: channelHash,
    })
    : Deno.args.length === 4
    ? inspectSnapshot(path, digest, { path: manager, digest: managerHash })
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Snapshot unverified. Keep delivery and workers stopped.");
    Deno.exitCode = 1;
  }
}
