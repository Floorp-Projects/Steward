import { tryObservation } from "./service_observations.ts";
import type { DatabaseSync } from "node:sqlite";
import { isMergeWait, type QAWait, qaWaitLabels } from "./ui/qa_wait.ts";
const reasons = new Map<string, QAWait>([
  ["formal workflow pins required", "schedule"],
  ["required CI schedule incomplete", "schedule"],
  ["formal sources disagree", "mismatch"],
  ["case records incomplete", "records"],
  ["formal evidence unavailable", "evidence"],
  ["missing evidence", "evidence"],
  ["formal QA unavailable", "schedule"],
  ["QA policy changed", "policy"],
  ["formal checks no longer passing", "checks"],
  ["formal approval changed", "approval"],
  ["PR changed", "head"],
  ["verification incomplete", "incomplete"],
  ["CI, QA or independent review incomplete", "incomplete"],
  ["required CI pending", "ci"],
  ["formal QA pending", "results"],
  ["verification pending", "verification"],
  ["review pending", "review"],
]);
export function qaWait(
  observation: unknown,
  reason: unknown,
  stage: unknown = "qa",
): QAWait | undefined {
  if (stage === "review") {
    return isMergeWait(observation) ? observation : undefined;
  }
  if (stage !== "qa") return undefined;
  if (
    !isMergeWait(observation) && typeof observation === "string" &&
    Object.hasOwn(qaWaitLabels, observation)
  ) return observation as QAWait;
  return typeof reason === "string" ? reasons.get(reason) : undefined;
}

// Scheduling and read failures can precede any result. Keep the latest
// observation outside history so retries cannot invalidate their own evidence.
export class FormalWaits {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS formal_waits(
    issue INTEGER PRIMARY KEY,cycle TEXT NOT NULL, revision INTEGER,reason TEXT)`);
  }
  // Called inside the same transaction that drops the obsolete review notice.
  // Preserve the active sweep and any more specific observation on this revision.
  markMerged(issue: number, revision: number) {
    this.db.prepare(
      `INSERT INTO formal_waits(issue,cycle,revision,reason) VALUES(?,?,?,'mergePending')
      ON CONFLICT(issue) DO UPDATE SET revision=excluded.revision,reason=excluded.reason
      WHERE formal_waits.revision IS NOT excluded.revision OR formal_waits.reason IS NULL`,
    ).run(issue, crypto.randomUUID(), revision);
  }
  // Delivery observes a sweep without replacing it. An initial review may
  // predate the first sweep, so a transition from no row also supersedes it.
  watch(issue: number) {
    const read = () =>
      this.db.prepare("SELECT cycle FROM formal_waits WHERE issue=?").get(issue)
        ?.cycle;
    const cycle = read();
    return () => read() === cycle;
  }
  begin(
    issue: number,
    mode: number,
    revision: number,
    stage: "qa" | "review" = "qa",
  ) {
    const cycle = crypto.randomUUID();
    const started = tryObservation(
      this.db,
      () =>
        this.db.prepare(`INSERT INTO formal_waits(issue,cycle)
     SELECT ?,? WHERE (SELECT max(id) FROM history WHERE issue=?)=?
     AND (SELECT revision FROM mode_revision WHERE id=1)=?
     ON CONFLICT(issue) DO UPDATE SET cycle=excluded.cycle`).run(
          issue,
          cycle,
          issue,
          revision,
          mode,
        ).changes,
    );
    const update = (reason: QAWait | null, observed = revision) => {
      if (reason !== null && !Object.hasOwn(qaWaitLabels, reason)) {
        throw Error("Invalid QA wait");
      }
      if (
        !started ||
        (reason !== null && isMergeWait(reason) !== (stage === "review"))
      ) return false;
      return !!tryObservation(this.db, () =>
        this.db.prepare(
          `UPDATE formal_waits SET revision=?,reason=? WHERE issue=? AND cycle=?
       AND (SELECT revision FROM mode_revision WHERE id=1)=?
       AND (SELECT mode FROM settings WHERE id=1)='running'
       AND (SELECT max(id) FROM history WHERE issue=?)=?
       AND EXISTS(SELECT 1 FROM jobs WHERE issue=? AND stage=? AND hold IS NULL)
       AND NOT EXISTS(SELECT 1 FROM github_intake WHERE issue=? AND (pending=1 OR assigned=1 OR state='closed'))`,
        )
          .run(
            observed,
            reason,
            issue,
            cycle,
            mode,
            issue,
            observed,
            issue,
            stage,
            issue,
          ).changes);
    };
    // Check through the same connection as the result transaction. A newer
    // sweep can supersede this one without appending a history event.
    const current = () =>
      !!started && !!this.db.prepare(
        "SELECT 1 FROM formal_waits WHERE issue=? AND cycle=?",
      ).get(issue, cycle);
    return Object.assign(update, { current });
  }
}
