import type { DatabaseSync } from "node:sqlite";
import type { Outbox } from "./outbox.ts";
import { receivedSeconds } from "./metrics.ts";

export function validateAging(thresholdSeconds: number, limit: number) {
  if (
    !Number.isSafeInteger(thresholdSeconds) || thresholdSeconds < 1 ||
    !Number.isInteger(limit) || limit < 1 || limit > 100
  ) throw Error("Invalid aging schedule");
}

// Receipt age is not an instruction to re-rank or resume a case. Record a
// durable reservation without advancing the issue revision used by workers.
export class AgingAlerts {
  constructor(
    private db: DatabaseSync,
    private outbox: Outbox,
    private tx: <T>(fn: () => T) => T,
  ) {
    db.exec(`CREATE INDEX IF NOT EXISTS aging_intake ON history(issue,id)
 WHERE event IN ('opened','backlog');
 CREATE TRIGGER IF NOT EXISTS retire_aging_notice
 AFTER UPDATE OF stage,hold ON jobs
 WHEN NEW.stage='closed' OR NEW.hold IN ('security','human-closed')
 BEGIN
 UPDATE operations SET withdrawn=1 WHERE issue=NEW.issue AND target='discord'
 AND event='aging' AND receipt IS NULL;
 END;
 CREATE TRIGGER IF NOT EXISTS retire_ambiguous_aging AFTER INSERT ON history
 WHEN NEW.event IN ('opened','backlog') AND EXISTS(
 SELECT 1 FROM history WHERE issue=NEW.issue AND event IN ('opened','backlog') AND id<>NEW.id)
 BEGIN
 UPDATE operations SET withdrawn=1 WHERE issue=NEW.issue AND target='discord'
 AND event='aging' AND receipt IS NULL;
 END;`);
    // Reconcile old queues before any sender starts. Withdrawn operations
    // with an uncertain result remain visible to receipt lookup.
    const invalid = `target='discord' AND event='aging' AND receipt IS NULL
      AND withdrawn=0 AND (SELECT count(*) FROM history
        WHERE issue=operations.issue AND event IN ('opened','backlog'))<>1`;
    if (
      db.prepare("SELECT 1 FROM operations WHERE " + invalid + " LIMIT 1").get()
    ) {
      db.exec("UPDATE operations SET withdrawn=1 WHERE " + invalid);
    }
  }
  // All age-based decisions use the same eligibility and unique intake.
  // Project only the timestamp needed from the intake record.
  private receipts(after: number, limit: number, issue?: number) {
    return this.db.prepare(
      `SELECT j.issue,j.stage,h.ts,CASE WHEN h.detail='' THEN ''
 WHEN json_valid(h.detail) THEN json_object('received',json_extract(h.detail,'$.received')) END AS detail FROM jobs j
 LEFT JOIN github_intake g USING(issue)
 JOIN history h ON h.id=(SELECT min(id) FROM history WHERE issue=j.issue AND event IN ('opened','backlog') HAVING count(*)=1)
 WHERE j.issue>? AND j.stage!='closed' AND j.hold IS NOT 'security' AND j.hold IS NOT 'human-closed'
 AND g.pending IS NOT 1 AND g.state IS NOT 'closed'
 ${issue === undefined ? "" : "AND j.issue=?"} ORDER BY j.issue LIMIT ?`,
    ).iterate(after, ...(issue === undefined ? [] : [issue]), limit);
  }
  ages(now: Date, issue?: number) {
    const at = Math.floor(now.getTime() / 1000);
    if (!Number.isFinite(at)) throw Error("Invalid observation time");
    const result = new Map<number, number>();
    for (const row of this.receipts(0, -1, issue)) {
      const start = receivedSeconds(row.ts, row.detail);
      if (start <= at) result.set(Number(row.issue), at - start);
    }
    return result;
  }
  scan(thresholdSeconds: number, limit: number, after = 0, now = new Date()) {
    validateAging(thresholdSeconds, limit);
    const at = Math.floor(now.getTime() / 1000);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isFinite(at)) {
      throw Error("Invalid aging cursor");
    }
    return this.tx(() => {
      if (
        this.db.prepare("SELECT mode FROM settings").get()?.mode !== "running"
      ) return { added: 0, next: after };
      const rows = [...this.receipts(after, limit)];
      let added = 0;
      const reserve = this.db.prepare(
        "INSERT OR IGNORE INTO signals(issue,token) VALUES(?,?)",
      );
      for (const row of rows) {
        const issue = Number(row.issue),
          ageSeconds = at - receivedSeconds(row.ts, row.detail);
        if (
          !Number.isSafeInteger(ageSeconds) || ageSeconds < thresholdSeconds
        ) continue;
        if (!reserve.run(issue, "aging/" + thresholdSeconds).changes) continue;
        this.outbox.reserve(
          issue,
          "aging",
          ["discord"],
          JSON.stringify({
            job: { issue, stage: row.stage },
            thresholdSeconds,
            ageSeconds,
          }),
        );
        added++;
      }
      return {
        added,
        next: rows.length === limit ? Number(rows.at(-1)!.issue) : null,
      };
    });
  }
}
