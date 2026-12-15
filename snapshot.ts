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
import { createHash } from "node:crypto";

// For a detached single-file SQLite copy in an isolated, static directory.
// The expected hash must come from the independent backup inventory.
export function snapshotDigest(path: string) {
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    try {
      Deno.lstatSync(path + suffix);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e;
    }
    throw Error("Not a standalone snapshot");
  }
  return regularFileDigest(path);
}

export function regularFileDigest(path: string) {
  const info = Deno.lstatSync(path);
  if (!info.isFile) throw Error("Expected a regular file");
  using f = Deno.openSync(path, { read: true });
  const opened = f.statSync();
  if (!opened.isFile || opened.size !== info.size) throw Error("File changed");
  const hash = createHash("sha256"), buffer = new Uint8Array(65536);
  let total = 0;
  for (let n = f.readSync(buffer); n !== null; n = f.readSync(buffer)) {
    total += n;
    if (!n || total > opened.size) throw Error("File changed");
    hash.update(buffer.subarray(0, n));
  }
  if (total !== opened.size) throw Error("File changed");
  return "sha256:" + hash.digest("hex");
}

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

// Compare every managed generation in both directions without attaching
// either database to a running Queue. Matching records cannot prove that
// storage and runtime still agree, or that the two copies are recent.
function managerSummary(q: DatabaseSync, copy: Copy) {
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
      "SELECT lineage,profile FROM manager_identity WHERE id=1",
    ).get();
    if (
      typeof lineage !== "string" || !/^[a-f0-9-]{36}$/.test(lineage) ||
      manager?.lineage !== lineage || typeof manager.profile !== "string" ||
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
      snapshotDigest(copy.path) !== copy.digest
    ) return null;
    return { retired, pending, unapplied, retiring, restricted };
  } finally {
    m.close();
  }
}

// Never start Queue, run schema migrations, consume a command, expose case
// contents or infer non-delivery from a point-in-time backup.
export function inspectSnapshot(
  path: string,
  expected: string,
  manager?: Copy,
) {
  try {
    if (
      !/^sha256:[a-f0-9]{64}$/.test(expected) ||
      snapshotDigest(path) !== expected
    ) return null;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!verified(db) || !privateHandoffsIntact(db)) return null;
      const branches = inspectBranches(db);
      const issueTransitions = inspectIssueTransitions(db);
      const partialSweeps = inspectProgress(db);
      const priorityReviews = inspectPriorities(db);
      const weeklyTotals = inspectHours(db);
      const deliveryRetries = inspectDeliveryReviews(db);
      const jiraTransitions = waitingTransitions(db);
      const retirements = inspectRetirements(db);
      const earlyFollowups = inspectEarlyFollowups(db);
      const workspaces = manager ? managerSummary(db, manager) : undefined;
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
  const [path, digest, manager, managerHash] = Deno.args;
  const result = Deno.args.length === 2
    ? inspectSnapshot(path, digest)
    : Deno.args.length === 4
    ? inspectSnapshot(path, digest, { path: manager, digest: managerHash })
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Snapshot unverified. Keep delivery and workers stopped.");
    Deno.exitCode = 1;
  }
}
