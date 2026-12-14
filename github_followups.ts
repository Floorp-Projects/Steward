import type { DatabaseSync } from "node:sqlite";
import type { CommentNotice } from "./github_answer_store.ts";

export const lastProposal =
  `SELECT event FROM history WHERE issue=j.issue AND event IN
        ('human-closed','human-reopened','reopen-proposed')
        ORDER BY id DESC LIMIT 1`;

export const readyFollowups =
  `SELECT f.comment,f.issue,f.intake,f.reporter,f.created,f.updated,f.seen,f.version
       FROM github_followups f JOIN github_intake g ON g.issue=f.issue AND g.revision=f.intake
       JOIN jobs j ON j.issue=f.issue WHERE f.eligible=1 AND f.deleted=0 AND j.stage='closed'
       AND (j.hold IS NULL OR (j.hold='human-closed' AND (${lastProposal}) IS NOT 'reopen-proposed')) AND g.tracked=1 AND g.pending=0
       AND g.assigned=0 AND g.state='closed' AND f.created>=g.updatedAt
       AND (SELECT mode FROM settings WHERE id=1)='running'`;

export type Followup =
  & Pick<
    CommentNotice,
    "issue" | "comment" | "reporter" | "created" | "updated" | "seen"
  >
  & { version: number; intake: number };

// Private identifiers for review only. A notice is never a reopening decision.
// Bind it to one closure, including when the signed close is still pending.
export class Followups {
  constructor(private db: DatabaseSync, private tx: <T>(fn: () => T) => T) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_followups(
       comment INTEGER PRIMARY KEY,issue INTEGER NOT NULL,intake INTEGER NOT NULL,
       reporter INTEGER NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL,seen TEXT NOT NULL,
       version INTEGER NOT NULL,eligible INTEGER NOT NULL,deleted INTEGER NOT NULL);
       CREATE INDEX IF NOT EXISTS followups_by_issue ON github_followups(issue,intake);`);
  }
  observe(n: CommentNotice, closed: boolean) {
    return this.tx(() => {
      if (
        this.db.prepare("SELECT 1 FROM github_answers WHERE comment=?").get(
          n.comment,
        )
      ) return undefined;
      const row = this.db.prepare(
        `SELECT g.revision,g.updatedAt FROM github_intake g JOIN jobs j USING(issue)
       WHERE g.issue=? AND g.tracked=1 AND g.state='closed' AND j.hold IS NOT 'security'`,
      ).get(n.issue);
      const earlier = this.db.prepare(
        "SELECT intake FROM github_followups WHERE comment=? AND issue=?",
      ).get(n.comment, n.issue);
      if (
        !earlier &&
        (!closed || !row || typeof row.updatedAt !== "string" ||
          n.created < row.updatedAt)
      ) return undefined;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          n.delivery,
          n.issue,
        ).changes
      ) return false;
      return !!this.db.prepare(`INSERT INTO github_followups
       (comment,issue,intake,reporter,created,updated,seen,version,eligible,deleted)
       VALUES(?,?,?,?,?,?,?,1,?,?)
       ON CONFLICT(comment) DO UPDATE SET updated=excluded.updated,seen=max(seen,excluded.seen),
       version=version+1,eligible=excluded.eligible,deleted=excluded.deleted
       WHERE issue=excluded.issue AND reporter=excluded.reporter AND created=excluded.created
       AND deleted=0 AND (excluded.deleted=1 OR (?=1 AND excluded.updated>=updated))`)
        .run(
          n.comment,
          n.issue,
          earlier?.intake ?? row!.revision,
          n.reporter,
          n.created,
          n.updated,
          n.seen,
          Number(closed && n.eligible),
          Number(n.action === "deleted"),
          Number(n.action === "edited"),
        ).changes;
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
