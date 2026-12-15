import { timestamp } from "./github_time.ts";
import type { DatabaseSync } from "node:sqlite";
import type { CommentNotice } from "./github_answer_store.ts";

export const lastProposal =
  `SELECT event FROM history WHERE issue=j.issue AND event IN
        ('human-closed','human-reopened','reopen-proposed')
        ORDER BY id DESC LIMIT 1`;

export const readyFollowups =
  `SELECT f.comment,f.issue,f.intake,f.reporter,f.created,f.updated,f.seen,f.version
       FROM github_followups f JOIN github_intake g ON g.issue=f.issue AND g.revision=f.intake
       LEFT JOIN github_followup_closures c ON c.issue=g.issue AND c.intake=g.revision
       JOIN jobs j ON j.issue=f.issue WHERE f.eligible=1 AND f.deleted=0 AND j.stage='closed'
       AND (j.hold IS NULL OR (j.hold='human-closed' AND (${lastProposal}) IS NOT 'reopen-proposed')) AND g.tracked=1 AND g.pending=0
       AND g.assigned=0 AND g.state='closed' AND f.created>=coalesce(c.closed_at,g.updatedAt)
       AND (SELECT mode FROM settings WHERE id=1)='running'`;

// The signed event reported a closed Issue. Deleting the comment later
// does not confirm that the Issue reopened. A later intake confirmation
// must supersede the reported closure before a queued job can start.
export const unconfirmedClosures = `SELECT e.issue FROM github_early_followups e
 JOIN github_intake g USING(issue)
 WHERE g.state='open' AND (g.revision<=e.prior OR g.updatedAt IS NULL OR g.updatedAt<=e.closed_at)`;

// Only unresolved notices on visible issues. The fact that a comment
// arrived does not make it eligible for reassessment or public delivery.
export const visibleEarlyFollowups = `SELECT e.issue,
  (g.revision=e.prior AND g.state='open') AS awaiting
  FROM github_early_followups e JOIN github_followups f USING(issue,comment)
  JOIN github_intake g USING(issue) JOIN jobs j USING(issue)
  WHERE f.intake=0 AND f.eligible=1 AND f.deleted=0 AND j.hold IS NOT 'security'
    AND g.tracked=1 AND g.pending=0
  UNION ALL
  SELECT f.issue,0 AS awaiting FROM github_followup_conflicts x
  JOIN github_followups f USING(comment) JOIN github_intake g USING(issue) JOIN jobs j USING(issue)
  WHERE f.deleted=0 AND f.eligible=0 AND (f.intake=0 OR f.intake=g.revision)
    AND j.hold IS NOT 'security' AND g.tracked=1 AND g.pending=0`;

export type Followup =
  & Pick<
    CommentNotice,
    "issue" | "comment" | "reporter" | "created" | "updated" | "seen"
  >
  & { version: number; intake: number };

// Private identifiers for review only. A notice is never a reopening decision.
// Bind it to one closure, including when the signed close is still pending.
export class Followups {
  constructor(
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
    private suspendWorking: (issue: number) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_followups(
       comment INTEGER PRIMARY KEY,issue INTEGER NOT NULL,intake INTEGER NOT NULL,
       reporter INTEGER NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL,seen TEXT NOT NULL,
       version INTEGER NOT NULL,eligible INTEGER NOT NULL,deleted INTEGER NOT NULL);
       CREATE TABLE IF NOT EXISTS github_followup_conflicts(
          comment INTEGER PRIMARY KEY);
       CREATE TABLE IF NOT EXISTS github_followup_closures(
          issue INTEGER PRIMARY KEY,intake INTEGER NOT NULL,closed_at TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS github_early_followups(
          comment INTEGER PRIMARY KEY,issue INTEGER NOT NULL,prior INTEGER NOT NULL,closed_at TEXT NOT NULL);
       CREATE INDEX IF NOT EXISTS early_by_issue ON github_early_followups(issue,prior);
       CREATE INDEX IF NOT EXISTS followups_by_issue ON github_followups(issue,intake);`);
  }
  // A superseded review reference must expire even for a late delivery.
  // Carry its comments only when the pending closure itself is unchanged.
  advancePending(issue: number, prior: number, closedAt?: string) {
    const bound = this.db.prepare(`UPDATE github_followup_closures SET intake=?
      WHERE issue=? AND intake=? AND (? IS NULL OR closed_at=?)`).run(
      prior + 1,
      issue,
      prior,
      closedAt ?? null,
      closedAt ?? null,
    );
    if (!bound.changes) return false;
    this.db.prepare(
      "UPDATE github_followups SET intake=? WHERE issue=? AND intake=?",
    ).run(prior + 1, issue, prior);
    return true;
  }
  // Called inside the signed Issue notice transaction. Zero is reserved for
  // comments that cannot be reviewed until the immediately following close.
  bindClosure(issue: number, intake: number, closedAt: string) {
    this.db.prepare(
      "INSERT OR REPLACE INTO github_followup_closures VALUES(?,?,?)",
    ).run(issue, intake, closedAt);
    this.db.prepare(
      `UPDATE github_followups SET intake=? WHERE issue=? AND intake=0
     AND comment IN (SELECT comment FROM github_early_followups WHERE issue=? AND prior=? AND closed_at=?)`,
    ).run(intake, issue, issue, intake - 1, closedAt);
    this.db.prepare(
      `DELETE FROM github_early_followups WHERE issue=? AND prior=? AND closed_at=?`,
    ).run(issue, intake - 1, closedAt);
  }
  observe(n: CommentNotice, closed: boolean, closedAt?: string) {
    if (
      closed && closedAt !== undefined &&
      (!timestamp(closedAt) || closedAt > n.seen)
    ) return false;
    return this.tx(() => {
      if (
        this.db.prepare("SELECT 1 FROM github_answers WHERE comment=?").get(
          n.comment,
        )
      ) return undefined;
      const row = this.db.prepare(
        `SELECT g.revision,g.updatedAt,g.state,c.closed_at FROM github_intake g JOIN jobs j USING(issue)
       LEFT JOIN github_followup_closures c ON c.issue=g.issue AND c.intake=g.revision
       WHERE g.issue=? AND g.tracked=1 AND j.hold IS NOT 'security'`,
      ).get(n.issue);
      const earlier = this.db.prepare(
        `SELECT f.intake,e.closed_at,x.comment AS conflict FROM github_followups f
         LEFT JOIN github_followup_conflicts x USING(comment)
         LEFT JOIN github_early_followups e USING(issue,comment)
         WHERE f.comment=? AND f.issue=?`,
      ).get(n.comment, n.issue);
      const early = row?.state === "open";
      const boundary = early ? closedAt : row?.closed_at ?? row?.updatedAt;
      if (
        !earlier &&
        (!closed || !row || typeof boundary !== "string" ||
          n.created < boundary ||
          (early &&
            (typeof row.updatedAt !== "string" || boundary < row.updatedAt ||
              n.seen < n.updated)) ||
          (closedAt !== undefined && closedAt !== boundary))
      ) return undefined;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          n.delivery,
          n.issue,
        ).changes
      ) return false;
      // An edit must invalidate the old review even if its Issue has since
      // closed again. Never transfer a comment to that later closure.
      const original = earlier?.intake === 0 ? earlier.closed_at : boundary;
      const sameClosure = closedAt === undefined ||
        (closedAt === original && n.created >= closedAt);
      const changed = !!this.db.prepare(`INSERT INTO github_followups
       (comment,issue,intake,reporter,created,updated,seen,version,eligible,deleted)
       VALUES(?,?,?,?,?,?,?,1,?,?)
       ON CONFLICT(comment) DO UPDATE SET updated=excluded.updated,seen=max(seen,excluded.seen),
       version=version+1,eligible=excluded.eligible,deleted=excluded.deleted
       WHERE issue=excluded.issue AND reporter=excluded.reporter AND created=excluded.created
       AND deleted=0 AND (excluded.deleted=1 OR (?=1 AND excluded.updated>=updated))`)
        .run(
          n.comment,
          n.issue,
          earlier?.intake ?? (early ? 0 : row!.revision),
          n.reporter,
          n.created,
          n.updated,
          n.seen,
          Number(closed && sameClosure && !earlier?.conflict && n.eligible),
          Number(n.action === "deleted"),
          Number(n.action === "edited"),
        ).changes;
      // Keep the mismatch across restart. A later edit without a time
      // cannot prove that the original association was correct.
      if (changed && earlier && closed && !sameClosure) {
        this.db.prepare(
          "INSERT OR IGNORE INTO github_followup_conflicts VALUES(?)",
        ).run(n.comment);
      }
      if (changed && !earlier && early) {
        this.db.prepare("INSERT INTO github_early_followups VALUES(?,?,?,?)")
          .run(n.comment, n.issue, row!.revision, closedAt!);
        this.suspendWorking(n.issue);
      }
      return changed;
    });
  }
  list(after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) {
      throw Error("Invalid followup cursor");
    }
    return this.db.prepare(
      readyFollowups + " AND f.comment>? ORDER BY f.comment LIMIT 100",
    ).all(after) as unknown as Followup[];
  }
  waiting() {
    return !!this.db.prepare(readyFollowups + " LIMIT 1").get();
  }
  closurePending(issue: number) {
    return !!this.db.prepare(
      `SELECT 1 FROM (${unconfirmedClosures}) WHERE issue=? LIMIT 1`,
    ).get(issue);
  }
  needsAttention() {
    return this.waiting() ||
      !!this.db.prepare(visibleEarlyFollowups + " LIMIT 1").get() ||
      !!this.db.prepare(
        `SELECT 1 FROM (${unconfirmedClosures}) u JOIN jobs j USING(issue)
          JOIN github_intake g USING(issue)
          WHERE j.hold IS NOT 'security' AND g.tracked=1 AND g.pending=0 LIMIT 1`,
      ).get();
  }
  active(issue: number) {
    return !!this.db.prepare(readyFollowups + " AND f.issue=? LIMIT 1").get(
      issue,
    );
  }
  get(comment: number) {
    return this.db.prepare(readyFollowups + " AND f.comment=?").get(comment) as
      | Followup
      | undefined;
  }
  unchanged(issue: number, intake: number, version: number) {
    return Number.isSafeInteger(intake) && intake > 0 &&
      Number.isSafeInteger(version) && version >= 0 &&
      !!this.db.prepare(
        "SELECT 1 FROM github_intake WHERE issue=? AND revision=? AND pending=0 AND state='closed' AND assigned=0 AND tracked=1",
      ).get(issue, intake) &&
      this.revision(issue, intake) === version;
  }
  revision(issue: number, intake: number) {
    return Number(
      this.db.prepare(
        "SELECT coalesce(sum(version),0) AS version FROM github_followups WHERE issue=? AND intake=?",
      ).get(issue, intake)?.version,
    );
  }
}

// Detached copy only. Distinguish a lost binding from an older schema, and
// never return issue, reporter or comment identifiers to an operator.
export function inspectEarlyFollowups(db: DatabaseSync) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
 AND name IN ('github_early_followups','github_followup_closures','github_followups')`)
    .all();
  const conflicts = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_followup_conflicts'",
  ).get();
  if (!tables.length && !conflicts) return null;
  const invalid = () => {
    throw Error("Incomplete followup ledger");
  };
  if (
    conflicts && (tables.length !== 3 || db.prepare(
      `SELECT 1 FROM github_followup_conflicts x LEFT JOIN github_followups f USING(comment)
     WHERE f.comment IS NULL OR f.eligible IS NOT 0 LIMIT 1`,
    ).get())
  ) invalid();
  if (tables.length === 1 && tables[0].name === "github_followups") {
    if (
      db.prepare("SELECT 1 FROM github_followups WHERE intake<=0 LIMIT 1").get()
    ) invalid();
    return null;
  }
  if (tables.length !== 3) invalid();
  if (
    db.prepare(
      `SELECT 1 FROM github_followups f LEFT JOIN github_early_followups e USING(comment)
   WHERE f.intake<0 OR (f.intake=0)<>(e.comment IS NOT NULL) LIMIT 1`,
    ).get()
  ) invalid();
  // Count issues separately from reviewable comments. Deleting the last
  // comment cannot establish that its Issue has since reopened.
  const counts = {
    awaitingClosure: 0,
    unmatched: conflicts
      ? Number(
        db.prepare(
          `SELECT count(*) AS n FROM github_followup_conflicts x
       JOIN github_followups f USING(comment) JOIN github_intake g USING(issue)
       WHERE f.deleted=0 AND (f.intake=0 OR f.intake=g.revision)`,
        ).get()!.n,
      )
      : 0,
    unconfirmedIssues: Number(
      db.prepare(
        `SELECT count(DISTINCT issue) AS n FROM (${unconfirmedClosures})`,
      ).get()!.n,
    ),
  };
  for (
    const row of db.prepare(
      `SELECT e.prior,e.closed_at,f.created,f.eligible,f.deleted,g.revision,g.state
   FROM github_early_followups e LEFT JOIN github_followups f USING(issue,comment)
   LEFT JOIN github_intake g USING(issue)`,
    ).iterate()
  ) {
    if (
      !Number.isSafeInteger(row.prior) || Number(row.prior) < 1 ||
      !Number.isSafeInteger(row.revision) ||
      Number(row.revision) < Number(row.prior) ||
      !timestamp(row.created) || !timestamp(row.closed_at) ||
      row.closed_at > row.created ||
      (row.eligible !== 0 && row.eligible !== 1) ||
      (row.deleted !== 0 && row.deleted !== 1) ||
      (row.deleted === 1 && row.eligible === 1)
    ) invalid();
    if (row.deleted === 1 || row.eligible === 0) continue;
    if (row.revision === row.prior && row.state === "open") {
      counts.awaitingClosure++;
    } else counts.unmatched++;
  }
  return counts;
}
