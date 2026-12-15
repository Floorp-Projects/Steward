import type { DatabaseSync } from "node:sqlite";
import { tryObservation } from "./service_observations.ts";
import { readHandoff, registrationSchema } from "./legacy_store.ts";

type Binding = { account: string; channel: string; thread: string };
export type DashboardHandoffs = {
  database: DatabaseSync;
  visibleThread: (actor: string, issue: number) => Binding | undefined;
};
type Counts = {
  owner: "steward" | "legacy";
  generation: number;
  reports: number;
  requests: number;
  replies: number;
};

// Authorize only visible jobs and pin all counts to one read snapshot.
// A missing or inconsistent record is not evidence of zero pending work.
export function handoffSummaries(
  source: DashboardHandoffs,
  actor: string,
  jobs: readonly { issue: number }[],
) {
  const allowed = new Map<number, Binding>();
  for (const { issue } of jobs) {
    try {
      const binding = source.visibleThread(actor, issue);
      if (binding?.thread && binding.channel && binding.account) {
        allowed.set(issue, {
          thread: binding.thread,
          channel: binding.channel,
          account: binding.account,
        });
      }
    } catch { /* An unavailable directory grants no access. */ }
  }
  const result = new Map<number, Counts | null>();
  if (!allowed.size) return result;
  const db = source.database;
  // Use a separate reader. Never display another transaction's uncommitted
  // progress, or wait behind a delivery writer during an emergency command.
  const observed = tryObservation(db, () => {
    db.exec("BEGIN");
    try {
      if (!registrationSchema(db)) return false;
      const created = db.prepare(
        "SELECT 1 FROM discord_creations WHERE issue=?",
      );
      for (const [issue, expected] of allowed) {
        if (created.get(issue)) continue;
        const row = readHandoff(db, issue);
        if (
          !row || row.account !== expected.account ||
          row.channel !== expected.channel || row.thread !== expected.thread
        ) {
          result.set(issue, null);
          continue;
        }
        result.set(issue, {
          owner: row.owner,
          generation: row.generation,
          reports: row.reports.length,
          requests: row.requests.filter((r) => r.state === "pending").length,
          replies: row.replies.filter((r) => r.state === "pending").length,
        });
      }
    } finally {
      db.exec("ROLLBACK");
    }
    return true;
  });
  if (!observed) {
    for (const issue of allowed.keys()) result.set(issue, null);
  }
  return result;
}
