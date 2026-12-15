import type { DatabaseSync } from "node:sqlite";
import { readHandoff } from "./legacy_store.ts";
import { matchMigration, type Thread } from "./legacy_migration.ts";
import { readInventoryFile } from "./discord_inventory_file.ts";
import type { Copy } from "./snapshot.ts";

export type ProgressEvidence = { exported: Copy; reviewed: Copy };
export type Completion = { ref: string; issue: number; generation: number };
export type Transfer = {
  issues: ReadonlySet<number>;
  owner: "legacy" | "steward";
  completions: Completion[];
  counts: Map<number, number>;
};

function readProgress(
  copy: Copy,
  expected: string,
  from: "legacy" | "steward",
) {
  const value = readInventoryFile(copy);
  if (
    !value || typeof value !== "object" ||
    Object.keys(value).length !== (from === "steward" ? 3 : 2) ||
    (from === "steward" && (!("owner" in value) || value.owner !== from)) ||
    !("checkpoint" in value) || value.checkpoint !== expected ||
    !("inventory" in value)
  ) throw Error("Unbound progress");
  return value.inventory;
}

// Both inputs describe the entire legacy estate at the same stopped point.
// Only the completion state may change. Never infer new work or undo receipts.
function changes(current: Thread, next: Thread) {
  const refs: string[] = [];
  for (const kind of ["requests", "replies"] as const) {
    let waiting = false;
    for (const [i, item] of current[kind].entries()) {
      const observed = next[kind][i];
      if (!observed || item.id !== observed.id) {
        throw Error("Changed reference");
      }
      if (item.state === observed.state) {
        if (item.state === "pending") waiting = true;
        continue;
      }
      if (item.state !== "pending" || (kind === "replies" && waiting)) {
        throw Error("Invalid progress");
      }
      refs.push(item.id);
    }
  }
  if (
    current.channel !== next.channel || current.thread !== next.thread ||
    JSON.stringify(current.reports) !== JSON.stringify(next.reports) ||
    current.requests.length !== next.requests.length ||
    current.replies.length !== next.replies.length
  ) throw Error("Changed inventory");
  return refs;
}

export function planTransfer(
  db: DatabaseSync,
  issues: ReadonlySet<number>,
  from: "legacy" | "steward",
  expected: string,
  evidence?: ProgressEvidence,
): Transfer {
  const latest = evidence
    ? matchMigration(
      readProgress(evidence.exported, expected, from),
      readProgress(evidence.reviewed, expected, from),
    )
    : undefined;
  if (latest && (!latest.ok || latest.threads.size !== issues.size)) {
    throw Error("Inconsistent progress");
  }
  const completions: Completion[] = [], counts = new Map<number, number>();
  for (const issue of issues) {
    const current = readHandoff(db, issue);
    if (!current || current.owner !== from) throw Error("Owner changed");
    if (!latest) {
      if (from === "legacy" && current.generation !== 0) {
        throw Error("Missing post-rollback progress");
      }
      continue;
    }
    const next = latest.threads.get(issue);
    if (!next || latest.account !== current.account) {
      throw Error("Different account or issue");
    }
    const refs = changes(current, next);
    // Steward completions must already be durable in this exact copy.
    // Only the legacy owner can report work completed outside this ledger.
    if (from === "steward" && refs.length) throw Error("Unrecorded progress");
    counts.set(issue, refs.length);
    for (const ref of refs) {
      completions.push({ ref, issue, generation: current.generation });
    }
  }
  return {
    issues,
    owner: from === "legacy" ? "steward" : "legacy",
    completions,
    counts,
  };
}
// Capture the outgoing owner's stopped state again after the candidate
// exists. Even monotone progress now makes that candidate stale.
export function matchesStoppedProgress(
  db: DatabaseSync,
  issues: ReadonlySet<number>,
  from: "legacy" | "steward",
  checkpoint: string,
  evidence: ProgressEvidence,
) {
  const latest = matchMigration(
    readProgress(evidence.exported, checkpoint, from),
    readProgress(evidence.reviewed, checkpoint, from),
  );
  if (!latest.ok || latest.threads.size !== issues.size || !issues.size) {
    return false;
  }
  const target = from === "legacy" ? "steward" : "legacy";
  for (const issue of issues) {
    const current = readHandoff(db, issue), next = latest.threads.get(issue);
    if (
      !current || !next || current.owner !== target || current.generation < 1 ||
      latest.account !== current.account || changes(current, next).length
    ) return false;
  }
  return true;
}
