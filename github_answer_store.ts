import type { DatabaseSync } from "node:sqlite";

export type CommentNotice = {
  issue: number;
  comment: number;
  reporter: number;
  created: string;
  updated: string;
  seen: string;
  delivery: string;
  action: "created" | "edited" | "deleted";
  eligible: boolean;
};
export type AnswerCandidate =
  & Omit<CommentNotice, "delivery" | "action" | "eligible">
  & {
    attempt: number;
    version: number;
    revision: number;
    modeRevision: number;
    approvedAt: string;
  };
export type AnswerProof = { candidate: AnswerCandidate; updatedAt: string };

// No body, login, URL or classifier output is stored. Keep a tombstone for
// deletions and bind every comment to its original attempt, even across edits.
export class GitHubAnswers {
  constructor(
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_answers(
      comment INTEGER PRIMARY KEY, issue INTEGER NOT NULL, attempt INTEGER NOT NULL,
      reporter INTEGER NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL,
      seen TEXT NOT NULL, version INTEGER NOT NULL, pending INTEGER NOT NULL,
      deleted INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS waiting_answers ON github_answers(comment) WHERE pending=1;`);
  }
  private first(delivery: string, issue: number) {
    return !!this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)")
      .run(delivery, issue).changes;
  }
  // A signed edit or deletion can arrive after the final question GET.
  // Keep the receipt for investigation and never republish the old operation.
  withdrawQuestion(
    issue: number,
    comment: number,
    bot: number,
    delivery: string,
  ) {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT o.id,j.attempt FROM operations o
        JOIN jobs j USING(issue) WHERE o.issue=? AND o.target='github'
        AND o.event='reporter' AND o.withdrawn=0 AND j.hold IS NOT 'security'
        AND json_valid(o.receipt) AND json_extract(o.receipt,'$.kind')='question'
        AND json_extract(o.receipt,'$.issue')=o.issue
        AND json_extract(o.receipt,'$.attempt')=j.attempt
        AND json_extract(o.receipt,'$.comment')=? AND json_extract(o.receipt,'$.botId')=?`)
        .get(issue, comment, bot);
      if (!row || !this.first(delivery, issue)) return false;
      this.db.prepare("UPDATE operations SET withdrawn=1 WHERE id=?").run(
        row.id,
      );
      this.db.prepare(
        "UPDATE github_answers SET pending=0 WHERE issue=? AND attempt=?",
      )
        .run(issue, row.attempt);
      return true;
    });
  }
  observe(n: CommentNotice) {
    return this.tx(() => {
      // An issue edit may have temporarily suspended the reporter wait.
      const job = this.db.prepare(`SELECT attempt FROM jobs j WHERE issue=?
        AND ((stage='reporter' AND hold IS NULL) OR
          (hold='github-check' AND EXISTS (SELECT 1 FROM github_waits w
           WHERE w.issue=j.issue AND w.stage='reporter')))`).get(n.issue);
      if (!job) return false;
      if (!this.first(n.delivery, n.issue)) return false;
      // A distinct edit may fall in the same second. Bump the local version
      // and require a new read, even if the REST timestamp has not changed.
      return !!this.db.prepare(`INSERT INTO github_answers
        (comment,issue,attempt,reporter,created,updated,seen,version,pending,deleted)
        VALUES(?,?,?,?,?,?,?,1,?,?)
        ON CONFLICT(comment) DO UPDATE SET updated=excluded.updated,
        seen=max(seen,excluded.seen),version=version+1,pending=excluded.pending,deleted=excluded.deleted
        WHERE issue=excluded.issue AND attempt=excluded.attempt AND reporter=excluded.reporter
        AND created=excluded.created AND deleted=0 AND
        (excluded.deleted=1 OR (?=1 AND excluded.updated>=updated))`)
        .run(
          n.comment,
          n.issue,
          job.attempt,
          n.reporter,
          n.created,
          n.updated,
          n.seen,
          Number(n.eligible),
          Number(n.action === "deleted"),
          Number(n.action === "edited"),
        ).changes;
    });
  }
  private readonly ready =
    `FROM github_answers a JOIN jobs j USING(issue,attempt)
    JOIN github_intake g USING(issue)
    WHERE a.pending=1 AND a.deleted=0 AND j.stage='reporter' AND j.hold IS NULL
    AND g.tracked=1 AND g.pending=0 AND g.assigned=0 AND g.state='open'
    AND (SELECT mode FROM settings WHERE id=1)!='emergency'`;
  list(after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) {
      throw Error("Invalid cursor");
    }
    return this.db.prepare(`SELECT a.comment ${this.ready}
      AND a.comment>? ORDER BY a.comment LIMIT 100`).all(after)
      .map((row) => Number(row.comment));
  }
  get(comment: number) {
    return this.db.prepare(
      `SELECT a.comment,a.issue,a.attempt,a.reporter,a.created,
      a.updated,a.seen,a.version,g.updatedAt AS approvedAt,
      (SELECT max(id) FROM history WHERE issue=a.issue) AS revision,
      (SELECT revision FROM mode_revision WHERE id=1) AS modeRevision
      ${this.ready} AND a.comment=?`,
    ).get(comment) as AnswerCandidate | undefined;
  }
  matches(c: AnswerCandidate) {
    const now = this.get(c.comment);
    return !!now && now.issue === c.issue && now.attempt === c.attempt &&
      now.reporter === c.reporter && now.created === c.created &&
      now.updated === c.updated && now.seen === c.seen &&
      now.version === c.version && now.revision === c.revision &&
      now.modeRevision === c.modeRevision && now.approvedAt === c.approvedAt;
  }
  ignore(c: AnswerCandidate) {
    return this.tx(() => {
      if (!this.matches(c)) return false;
      this.db.prepare("UPDATE github_answers SET pending=0 WHERE comment=?")
        .run(c.comment);
      return true;
    });
  }
  // Called only after the queue rechecked the evidence and inserted the
  // unique signal, in the same transaction as the transition to queued.
  complete({ candidate, updatedAt }: AnswerProof) {
    this.db.prepare(
      "UPDATE github_answers SET pending=0 WHERE issue=? AND attempt=?",
    )
      .run(candidate.issue, candidate.attempt);
    this.db.prepare(
      "UPDATE github_intake SET updatedAt=?,revision=revision+1 WHERE issue=?",
    )
      .run(updatedAt, candidate.issue);
  }
}
