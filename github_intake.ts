import type { DatabaseSync } from "node:sqlite";
import { TransitionStore } from "./github_transition_store.ts";
import { type AnswerCandidate, GitHubAnswers } from "./github_answer_store.ts";
import type { Job } from "./queue.ts";
import type { IssueState } from "./github_reader.ts";

export const actions = [
  "opened",
  "edited",
  "assigned",
  "unassigned",
  "closed",
  "reopened",
  "deleted",
  "transferred",
] as const;
export const pendingActions = [
  ...actions,
  "legacy",
  "backlog",
  "preflight",
  "answer",
] as const;
type Notice = Pick<IssueState, "issue" | "state" | "assigned" | "updatedAt"> & {
  delivery: string;
  senderBot?: number;
  action: typeof actions[number];
};
export type Pending = {
  issue: number;
  revision: number;
  action: typeof pendingActions[number];
  updatedAt: string | null;
};
type Result =
  | "queued"
  | "assigned"
  | "closed"
  | "held"
  | "security"
  | "stale"
  | "stopping";

export function timestamp(v: unknown): v is string {
  return typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v) &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString() === v.replace("Z", ".000Z");
}

// The revision is local to this issue. Delivery IDs are only deduplication keys.
// No network or user callbacks run under the SQLite write lock.
export class GitHubIntake {
  readonly stateWrites: TransitionStore;
  readonly answers: GitHubAnswers;
  constructor(
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
    private job: (issue: number) => Job | undefined,
    private log: (issue: number, event: string, detail: string) => void,
  ) {
    this.stateWrites = new TransitionStore(db, tx);
    db.exec(`CREATE TABLE IF NOT EXISTS github_intake(
      issue INTEGER PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,
      updatedAt TEXT,state TEXT,assigned INTEGER,tracked INTEGER NOT NULL,pending INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS github_waiting ON github_intake(issue) WHERE pending=1 AND tracked=1;
      CREATE TABLE IF NOT EXISTS github_transitions(
        issue INTEGER PRIMARY KEY, state TEXT NOT NULL,updatedAt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_waits(
        issue INTEGER PRIMARY KEY,stage TEXT NOT NULL,hold TEXT,reason TEXT,expected TEXT);
      INSERT OR IGNORE INTO github_intake(issue,revision,action,tracked,pending)
        SELECT issue,1,'legacy',1,1 FROM inbox;`);
    this.answers = new GitHubAnswers(db, tx);
    tx(() => {
      const columns = db.prepare("PRAGMA table_info(inbox)").all();
      if (!columns.some((c) => c.name === "backlog")) {
        db.exec(
          "ALTER TABLE inbox ADD COLUMN backlog INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
  }
  list(limit = 100, after = 0) {
    if (
      !Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) ||
      limit < 1 || limit > 100
    ) throw Error("Invalid page");
    return this.db.prepare(
      `SELECT issue,revision,action,updatedAt FROM github_intake
      WHERE pending=1 AND tracked=1 AND issue>? ORDER BY issue LIMIT ?`,
    ).all(after, limit) as unknown as Pending[];
  }
  get(issue: number) {
    return this.db.prepare(
      `SELECT issue,revision,action,updatedAt FROM github_intake
      WHERE issue=? AND pending=1 AND tracked=1`,
    ).get(issue) as Pending | undefined;
  }
  approvedVersion(issue: number): string | null {
    const row = this.db.prepare(
      `SELECT g.updatedAt FROM github_intake g JOIN jobs j USING(issue)
      WHERE issue=? AND g.tracked=1 AND g.pending=0 AND g.assigned=0
        AND g.state='open' AND j.hold IS NOT 'security'`,
    ).get(issue);
    return timestamp(row?.updatedAt) ? row.updatedAt : null;
  }
  restricted(issue: number) {
    return !!this.db.prepare(`SELECT 1 FROM github_intake WHERE issue=?
      AND (pending=1 OR assigned=1 OR state='closed')`).get(issue);
  }
  // Stop publications before handing a suspect reply to the existing intake
  // quarantine. A crash between these commits leaves the issue hidden.
  quarantineAnswer(candidate: AnswerCandidate) {
    const { issue } = candidate;
    const revision = this.tx(() => {
      if (!this.answers.matches(candidate)) return;
      GitHubIntake.rememberWait(this.db, this.job(issue)!);
      this.db.prepare(`UPDATE jobs SET stage='blocked',hold='github-check',
        reason='GitHub update',expected=NULL WHERE issue=?`).run(issue);
      return Number(
        this.db.prepare(`UPDATE github_intake SET pending=1,
        revision=revision+1,action='answer' WHERE issue=? RETURNING revision`)
          .get(issue)!.revision,
      );
    });
    return revision !== undefined &&
      this.confirm(issue, revision, "security") === "security";
  }
  // A listing does not classify or publish issues. Replaying a page after a
  // crash does not replace a newer notice, reopen a job, or create deliveries.
  stageBacklog(items: readonly IssueState[]) {
    return this.tx(() => {
      let added = 0;
      for (const { issue, assigned, state, updatedAt } of items) {
        if (
          !Number.isSafeInteger(issue) || issue < 1 || state !== "open" ||
          typeof assigned !== "boolean" || !timestamp(updatedAt)
        ) {
          throw Error("Invalid backlog item");
        }
        if (
          this.job(issue) ||
          this.db.prepare("SELECT 1 FROM inbox WHERE issue=?").get(issue)
        ) continue;
        if (this.adoptBacklog(issue, null)) {
          added++;
          continue;
        }
        const inserted = this.db.prepare(
          `INSERT OR IGNORE INTO github_intake
           (issue,revision,action,updatedAt,state,assigned,tracked,pending)
           VALUES(?,1,'backlog',?,'open',?,1,1)`,
        ).run(issue, updatedAt, Number(assigned)).changes;
        if (!inserted) continue;
        this.db.prepare(
          "INSERT INTO inbox(issue,assigned,backlog) VALUES(?,?,1)",
        ).run(issue, Number(assigned));
        added++;
      }
      return added;
    });
  }
  // Queue.deferClaim has rechecked identity and priority in the same transaction.
  deferStart(snapshot: IssueState) {
    const { issue, assigned, state, updatedAt } = snapshot;
    const job = this.job(issue);
    if (
      job?.stage !== "queued" || job.hold || this.restricted(issue) ||
      typeof assigned !== "boolean" || !timestamp(updatedAt) ||
      (state !== "open" && state !== "closed")
    ) return false;
    if (state === "closed") this.transition(issue, "closed", updatedAt);
    this.db.prepare(
      `INSERT INTO github_intake
       (issue,revision,action,updatedAt,state,assigned,tracked,pending)
       VALUES(?,1,'preflight',?,?,?,1,1)
       ON CONFLICT(issue) DO UPDATE SET revision=revision+1,action='preflight',
       updatedAt=excluded.updatedAt,state=excluded.state,assigned=excluded.assigned,
       tracked=1,pending=1`,
    ).run(issue, updatedAt, state, Number(assigned));
    this.db.prepare(
      `UPDATE jobs SET stage='blocked',hold='github-check',reason='GitHub update',
       expected=NULL WHERE issue=?`,
    ).run(issue);
    return true;
  }
  // Queue.receive owns the transaction and validates the trusted backlog entry.
  // An older issue may never receive an opened delivery. Keep the latest notice
  // and require the same revision and snapshot checks as for a new issue.
  adoptBacklog(issue: number, hold: "security" | "assigned" | null) {
    const confidential = hold === "security";
    const row = this.db.prepare(
      `UPDATE github_intake SET tracked=1,revision=revision+1,pending=?
       WHERE issue=? AND tracked=0 AND pending=1 RETURNING assigned`,
    ).get(Number(!confidential), issue);
    if (!row) return false;
    if (confidential) {
      this.db.prepare(
        `INSERT INTO jobs(issue,stage,backlog,hold,reason)
         VALUES(?,'blocked',1,'security','security')`,
      ).run(issue);
      this.log(issue, "backlog", "");
    } else {
      this.db.prepare(
        "INSERT INTO inbox(issue,assigned,backlog) VALUES(?,?,1)",
      ).run(issue, hold === "assigned" ? 1 : row.assigned);
    }
    return true;
  }
  private transition(
    issue: number,
    state: "open" | "closed" | "confirmed-open",
    updatedAt: string,
  ) {
    this.db.prepare(`INSERT INTO github_transitions VALUES(?,?,?)
      ON CONFLICT(issue) DO UPDATE SET state=excluded.state,updatedAt=excluded.updatedAt
      WHERE excluded.updatedAt>=github_transitions.updatedAt`).run(
      issue,
      state,
      updatedAt,
    );
  }
  // Both the ordered timeline and the webhook path own a write transaction
  // when saving a wait. A close must not authorize an unrelated decision.
  static rememberWait(
    db: DatabaseSync,
    j: Pick<Job, "issue" | "stage" | "hold" | "reason" | "expected">,
  ) {
    if (
      j.stage === "blocked" &&
      ["github-check", "assigned", "security", "human-closed"].includes(
        j.hold ?? "",
      )
    ) return;
    db.prepare("INSERT OR IGNORE INTO github_waits VALUES(?,?,?,?,?)")
      .run(j.issue, j.stage, j.hold, j.reason, j.expected);
  }
  static restoreWait(
    db: DatabaseSync,
    issue: number,
    scope: "blocked" | "all",
  ) {
    const paused = db.prepare(
      `DELETE FROM github_waits WHERE issue=? AND (?='all' OR stage='blocked')
       RETURNING stage,hold,reason,expected`,
    ).get(issue, scope);
    if (!paused) return false;
    db.prepare(
      "UPDATE jobs SET stage=?,hold=?,reason=?,expected=? WHERE issue=?",
    ).run(paused.stage, paused.hold, paused.reason, paused.expected, issue);
    return true;
  }
  observe(n: Notice) {
    const { issue, delivery, action, updatedAt, state, assigned } = n;
    if (
      !Number.isSafeInteger(issue) || issue <= 0 || !actions.includes(action) ||
      !timestamp(updatedAt) || !delivery.trim() || delivery.length > 128 ||
      typeof assigned !== "boolean" || !["open", "closed"].includes(state)
    ) return false;
    return this.tx(() => {
      const current = this.job(issue);
      if (current?.hold === "security") return false;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          delivery,
          issue,
        ).changes
      ) return false;
      const old = this.db.prepare("SELECT * FROM github_intake WHERE issue=?")
        .get(issue);
      const waiting = this.db.prepare("SELECT 1 FROM inbox WHERE issue=?").get(
        issue,
      );
      if (action === "opened" && (current || waiting || old?.tracked)) {
        return false;
      }
      const tracked =
        !!(current || waiting || old?.tracked || action === "opened");
      // A pre-open notification must survive a delayed delivery of issues.opened.
      const retain = old?.updatedAt && (String(old.updatedAt) > updatedAt ||
        (action === "opened" && old.updatedAt === updatedAt));
      const revision = Number(old?.revision ?? 0) + 1;
      // Edits and assignment changes must not erase an earlier explicit reopen.
      if (action === "reopened" || state === "closed") {
        this.transition(issue, state, updatedAt);
      }
      this.db.prepare(`INSERT OR REPLACE INTO github_intake
        (issue,revision,action,updatedAt,state,assigned,tracked,pending) VALUES(?,?,?,?,?,?,?,1)`)
        .run(
          issue,
          revision,
          retain ? old.action : action,
          retain ? old.updatedAt : updatedAt,
          retain ? old.state : state,
          retain ? old.assigned : Number(assigned),
          Number(tracked),
        );
      if (!tracked) return true;
      if (
        !retain && old?.pending === 0 && current && !assigned &&
        (action === "closed" || action === "reopened") && n.senderBot &&
        Number.isSafeInteger(n.senderBot) && n.senderBot > 0
      ) {
        this.stateWrites.observe(issue, revision, n.senderBot);
      }
      if (!current) {
        this.db.prepare(`INSERT INTO inbox(issue,assigned) VALUES(?,?)
         ON CONFLICT(issue) DO UPDATE SET assigned=excluded.assigned`)
          .run(issue, retain ? old.assigned : Number(assigned));
        return true;
      }
      // Suspend live work immediately. Only the owning worker can confirm deletion.
      if (current.stage === "working") {
        const stop = this.db.prepare(
          "SELECT plan FROM stops WHERE issue=? AND attempt=?",
        ).get(issue, current.attempt);
        const plan = stop && JSON.parse(String(stop.plan));
        if (plan?.next.stage !== "blocked") {
          const ref = plan?.ref ?? current.checkpoint ??
            issue + "/" + current.attempt;
          const next = {
            stage: "blocked",
            hold: "github-check",
            reason: "GitHub update",
          };
          this.db.prepare("INSERT OR REPLACE INTO stops VALUES(?,?,?)").run(
            issue,
            current.attempt,
            JSON.stringify({ ref, next }),
          );
          this.db.prepare("UPDATE jobs SET hold='github-check' WHERE issue=?")
            .run(issue);
        }
      } else if (current.stage !== "closed" && current.stage !== "blocked") {
        if (current.stage !== "queued") {
          GitHubIntake.rememberWait(this.db, current);
        }
        this.db.prepare(`UPDATE jobs SET stage='blocked',hold='github-check',
          reason='GitHub update',expected=NULL WHERE issue=?`).run(issue);
      }
      return true;
    });
  }

  // Called by a trusted local operator. Quarantine does not require a public API read.
  confirm(
    issue: number,
    revision: number,
    decision: "normal" | "security",
    snapshot?: IssueState,
  ): Result {
    return this.tx<Result>(() => {
      const row = this.db.prepare(
        "SELECT * FROM github_intake WHERE issue=? AND tracked=1 AND pending=1",
      ).get(issue);
      if (!row || row.revision !== revision) return "stale";
      const current = this.job(issue);
      const confidential = decision === "security";
      let cancelledClose: number | undefined;
      if (current?.stage === "working" && !confidential) return "stopping";
      if (!confidential) {
        const transition = this.db.prepare(
          "SELECT state FROM github_transitions WHERE issue=?",
        ).get(issue);
        // A local decision may still be waiting for publication. If the last
        // close provably never went out, an open Issue has no reopen event to
        // wait for. Never infer absence from an open snapshot alone.
        if (
          snapshot?.state === "open" && current?.stage === "closed" &&
          transition?.state !== "open"
        ) {
          if (current.hold || transition?.state === "closed") return "stale";
          const close = this.db.prepare(
            `SELECT id,tries,error,receipt,withdrawn FROM operations
             WHERE issue=? AND target='github' AND event='closed'
             ORDER BY id DESC LIMIT 1`,
          ).get(issue);
          if (
            !close || close.withdrawn !== 0 || close.receipt !== null ||
            (close.tries !== 0 && close.error !== "not sent")
          ) return "stale";
          cancelledClose = Number(close.id);
        }
        if (
          decision !== "normal" || !snapshot || snapshot.issue !== issue ||
          !timestamp(snapshot.updatedAt) ||
          typeof snapshot.assigned !== "boolean" ||
          !["open", "closed"].includes(snapshot.state) ||
          this.db.prepare("SELECT mode FROM settings").get()?.mode ===
            "emergency" ||
          !["User", "Bot", "other"].includes(snapshot.author) ||
          (snapshot.state === "open" && transition?.state === "closed") ||
          (row.updatedAt && (snapshot.updatedAt < String(row.updatedAt) ||
            (snapshot.updatedAt === row.updatedAt &&
              (snapshot.state !== row.state ||
                Number(snapshot.assigned) !== row.assigned)))) ||
          ["deleted", "transferred"].includes(String(row.action))
        ) return "stale";
      }
      const first = this.db.prepare(
        "DELETE FROM inbox WHERE issue=? RETURNING received,backlog",
      ).get(issue);
      if (!current && !first) throw Error("Intake missing");
      const closed = snapshot?.state === "closed";
      if (snapshot && !confidential) {
        // Consume the reopen so an edit cannot reuse it after a future close.
        this.transition(
          issue,
          closed ? "closed" : "confirmed-open",
          snapshot.updatedAt,
        );
      }
      let result: Result = confidential
        ? "security"
        : closed
        ? "closed"
        : snapshot?.assigned
        ? "assigned"
        : "queued";
      const independent = current?.stage === "blocked" &&
        current.hold !== "github-check" && current.hold !== "assigned";
      if (closed && current && independent) {
        GitHubIntake.rememberWait(this.db, current);
      }
      if (!confidential && !closed && independent) result = "held";
      if (confidential || closed || snapshot?.assigned) {
        // A confirmed close or change of ownership invalidates the old QA/reply
        // workflow. Independent decision holds must survive a later reopen.
        this.db.prepare(
          "DELETE FROM github_waits WHERE issue=? AND (?=1 OR stage!='blocked')",
        ).run(issue, Number(confidential));
      }
      if (
        !closed && !confidential && !snapshot?.assigned &&
        GitHubIntake.restoreWait(this.db, issue, "all")
      ) {
        result = "held";
      }
      if (current?.stage === "working" && confidential) {
        // Redact immediately but keep the occupied slot until the host confirms cleanup.
        this.db.prepare(
          "UPDATE jobs SET hold='security',reason='security',expected=NULL WHERE issue=?",
        ).run(issue);
      } else if (result !== "held") {
        const stage = result === "queued"
          ? "queued"
          : result === "closed"
          ? "closed"
          : "blocked";
        const hold = result === "queued"
          ? null
          : result === "closed"
          ? "human-closed"
          : result;
        this.db.prepare(
          `INSERT INTO jobs(issue,stage,backlog,hold,reason) VALUES(?,?,?,?,?)
          ON CONFLICT(issue) DO UPDATE SET stage=excluded.stage,hold=excluded.hold,
          reason=excluded.reason,expected=NULL`,
        ).run(issue, stage, first?.backlog ?? 0, hold, hold);
      }
      this.db.prepare(
        `UPDATE github_intake SET pending=0,updatedAt=coalesce(?,updatedAt),
        state=coalesce(?,state),assigned=coalesce(?,assigned) WHERE issue=?`,
      )
        .run(
          snapshot?.updatedAt ?? null,
          snapshot?.state ?? null,
          snapshot ? Number(snapshot.assigned) : null,
          issue,
        );
      // Suppress obsolete publications. Keep uncertain attempts available for receipt lookup.
      const reopened = current?.stage === "closed" && !closed && !confidential;
      if (
        confidential || reopened || (current && (closed || snapshot?.assigned))
      ) {
        this.db.prepare(
          `UPDATE operations SET withdrawn=1 WHERE issue=? AND receipt IS NULL
          AND (?=1 OR target IN ('github','discord'))`,
        ).run(issue, Number(confidential));
      }
      const event = first
        ? (first.backlog ? "backlog" : "opened")
        : result === "closed"
        ? "human-closed"
        : reopened && !cancelledClose
        ? "human-reopened"
        : result === "queued"
        ? "resumed"
        : "intake-reviewed";
      this.log(
        issue,
        event,
        JSON.stringify({
          received: first?.received,
          revision,
          result,
          cancelledClose,
        }),
      );
      this.db.prepare(
        "INSERT INTO audit(actor,action,before,after,allowed) VALUES(?,?,?,?,1)",
      )
        .run(
          "local/intake",
          "classify",
          JSON.stringify({ issue, revision }),
          result,
        );
      return result;
    });
  }
}
