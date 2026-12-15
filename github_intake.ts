import { timestamp } from "./github_time.ts";
import { Followups, unconfirmedClosures } from "./github_followups.ts";
import { PrivateHandoffs } from "./private_handoff.ts";
import type { DatabaseSync } from "node:sqlite";
import { TransitionStore } from "./github_transition_store.ts";
import { type OpeningProof, OpeningStore } from "./github_opening_store.ts";
import { BranchStore } from "./github_branch_store.ts";
import { PublicationStore } from "./github_publication_store.ts";
import { type AnswerCandidate, GitHubAnswers } from "./github_answer_store.ts";
import type { ClosedTarget, Job } from "./queue.ts";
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
  "backlog-opened",
  "preflight",
  "unavailable",
  "active-check",
  "private-check",
  "closure-check",
  "answer",
] as const;
type Notice = Pick<IssueState, "issue" | "state" | "assigned" | "updatedAt"> & {
  delivery: string;
  senderBot?: number;
  closedAt?: string;
  action: typeof actions[number];
};
export type Pending = {
  issue: number;
  revision: number;
  action: typeof pendingActions[number];
  updatedAt: string | null;
};
export type Opening = {
  issue: number;
  revision: number;
  updatedAt: string;
  assigned: boolean;
};
type ActiveTarget = {
  issue: number;
  attempt: number;
  revision: number;
  modeRevision: number;
  updatedAt: string;
};
type Result =
  | "queued"
  | "assigned"
  | "closed"
  | "held"
  | "security"
  | "stale"
  | "stopping";

export { timestamp };

function validatePage(limit: number, after: number) {
  if (
    !Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) ||
    limit < 1 || limit > 100
  ) throw Error("Invalid page");
}

// The revision is local to this issue. Delivery IDs are only deduplication keys.
// No network or user callbacks run under the SQLite write lock.
export class GitHubIntake {
  readonly referrals: PrivateHandoffs;
  readonly openingClaims: OpeningStore;
  readonly stateWrites: TransitionStore;
  readonly publications: PublicationStore;
  readonly branches: BranchStore;
  readonly followups: Followups;
  readonly answers: GitHubAnswers;
  constructor(
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
    private job: (issue: number) => Job | undefined,
    private log: (issue: number, event: string, detail: string) => void,
  ) {
    this.stateWrites = new TransitionStore(db, tx);
    this.publications = new PublicationStore(db);
    this.branches = new BranchStore(db);
    db.exec(`CREATE TABLE IF NOT EXISTS github_intake(
      issue INTEGER PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,
      updatedAt TEXT,state TEXT,assigned INTEGER,tracked INTEGER NOT NULL,pending INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS github_waiting ON github_intake(issue) WHERE pending=1 AND tracked=1;
      CREATE VIEW IF NOT EXISTS github_first_openings AS
        SELECT * FROM github_intake WHERE pending=1 AND tracked=1 AND state='open'
        AND ((action='opened' AND revision=1) OR (action='backlog-opened' AND revision=2));
      CREATE TABLE IF NOT EXISTS github_opening_reviews(
        id INTEGER PRIMARY KEY, issue INTEGER NOT NULL UNIQUE,
        revision INTEGER NOT NULL, updatedAt TEXT NOT NULL, assigned INTEGER NOT NULL,
        authority TEXT NOT NULL, record INTEGER NOT NULL, contentDigest TEXT NOT NULL,
        reportDigest TEXT,
        verdict TEXT NOT NULL CHECK(verdict IN ('normal','security')),
        UNIQUE(authority,record));
      CREATE INDEX IF NOT EXISTS github_opening_handoffs
        ON github_opening_reviews(id) WHERE verdict='security';
      CREATE TABLE IF NOT EXISTS github_opening_revocations(
        issue INTEGER PRIMARY KEY, revision INTEGER NOT NULL, authority TEXT NOT NULL,
        record INTEGER NOT NULL, contentDigest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_transitions(
        issue INTEGER PRIMARY KEY, state TEXT NOT NULL,updatedAt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_waits(
        issue INTEGER PRIMARY KEY,stage TEXT NOT NULL,hold TEXT,reason TEXT,expected TEXT);
      INSERT OR IGNORE INTO github_intake(issue,revision,action,tracked,pending)
        SELECT issue,1,'legacy',1,1 FROM inbox;`);
    this.referrals = tx(() => new PrivateHandoffs(db));
    const suspendWorking = (issue: number) => {
      // Fence any planned QA handoff in the same commit as the notice.
      // The worker retains the slot until it proves deletion.
      const job = this.job(issue);
      if (job?.stage === "working" && !job.hold) this.suspend(job);
    };
    this.followups = new Followups(db, tx, suspendWorking);
    this.answers = new GitHubAnswers(db, tx);
    this.openingClaims = new OpeningStore(db, tx);
    tx(() => {
      // Create the proof table and suspend old metadata-only approvals together.
      // A second process waits for the migration, and reopening cannot replay it.
      if (
        !db.prepare("PRAGMA table_info(github_opening_reviews)").all().some(
          (c) => c.name === "reportDigest",
        )
      ) {
        db.exec(
          "ALTER TABLE github_opening_reviews ADD COLUMN reportDigest TEXT",
        );
      }
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='github_manual_reviews'",
        ).get()
      ) {
        db.exec(`CREATE TABLE IF NOT EXISTS github_manual_reviews(
        issue INTEGER NOT NULL, revision INTEGER NOT NULL, updatedAt TEXT NOT NULL,
        state TEXT NOT NULL, assigned INTEGER NOT NULL, contentDigest TEXT NOT NULL,
        PRIMARY KEY(issue,revision));`);
        const legacy = db.prepare(
          `SELECT g.issue FROM github_intake g JOIN jobs j USING(issue)
          WHERE g.tracked=1 AND j.hold IS NOT 'security'
          AND (g.pending=0 OR EXISTS (SELECT 1 FROM github_own_events n
            WHERE n.issue=g.issue AND n.revision=g.revision AND n.event IS NULL
            AND g.action IN ('closed','reopened')))
          AND (NOT EXISTS(SELECT 1 FROM github_opening_reviews r WHERE r.issue=g.issue AND r.verdict='normal')
          OR g.issue IN (SELECT json_extract(before,'$.issue') FROM audit
            WHERE actor='local/intake' AND action='classify' AND allowed=1 AND json_valid(before)))`,
        ).all();
        for (const row of legacy) {
          const issue = Number(row.issue);
          db.prepare(
            "UPDATE github_intake SET revision=revision+1,pending=1,action='legacy' WHERE issue=?",
          ).run(issue);
          this.suspend(this.job(issue)!);
        }
      }
      // Restore the same fence for queues created before early notices
      // invalidated active work. There is at most one occupied slot.
      const active = db.prepare(
        `SELECT j.issue FROM jobs j WHERE j.stage='working' AND j.hold IS NULL
        AND EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=j.issue)`,
      ).get();
      if (active) suspendWorking(Number(active.issue));
      // Older builds could stop after marking a confidential answer pending,
      // before the terminal hold and withdrawal. Keep it for private review.
      db.exec(`UPDATE jobs SET hold='security', reason='security', expected=NULL
          WHERE stage='blocked' AND hold='github-check' AND issue IN
          (SELECT issue FROM github_intake WHERE pending=1 AND tracked=1 AND action='answer');
        UPDATE operations SET withdrawn=1 WHERE receipt IS NULL AND withdrawn=0
          AND issue IN (SELECT issue FROM github_intake WHERE pending=1 AND tracked=1 AND action='answer');`);
      const columns = db.prepare("PRAGMA table_info(inbox)").all();
      if (!columns.some((c) => c.name === "backlog")) {
        db.exec(
          "ALTER TABLE inbox ADD COLUMN backlog INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
  }
  // A later edit still needs operator review. The marker identifies the
  // original deferral, never a decision about the current revision.
  manualIntakeCount(after = 0, through = Number.MAX_SAFE_INTEGER) {
    const row = this.db.prepare(
      `SELECT count(*) AS total FROM github_opening_manual m
      JOIN github_intake g ON g.issue=m.issue AND g.revision>=m.revision
      WHERE g.pending=1 AND g.tracked=1 AND m.issue>? AND m.issue<=?`,
    ).get(after, through);
    return Number(row!.total);
  }
  list(limit = 100, after = 0, manualOnly = false) {
    return pendingIntake(this.db, limit, after, manualOnly);
  }
  get(issue: number) {
    return this.db.prepare(
      `SELECT issue,revision,action,updatedAt FROM github_intake
      WHERE issue=? AND pending=1 AND tracked=1`,
    ).get(issue) as Pending | undefined;
  }
  // A prior edit, a delayed open after another notification, a backlog
  // import, and a synthetic/legacy inbox row all require operator review.
  openings(limit: number, after = 0): Opening[] {
    validatePage(limit, after);
    return this.db.prepare(`
      SELECT g.issue,g.revision,g.updatedAt,g.assigned FROM github_first_openings g
      JOIN inbox i USING(issue)
      WHERE g.assigned=i.assigned AND i.backlog=0
        AND NOT EXISTS(SELECT 1 FROM github_opening_manual m
          WHERE m.issue=g.issue AND m.revision<=g.revision)
        AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.issue=g.issue)
        AND g.issue>? ORDER BY g.issue LIMIT ?
    `).all(after, limit).map((r) => ({
      issue: Number(r.issue),
      revision: Number(r.revision),
      updatedAt: String(r.updatedAt),
      assigned: r.assigned === 1,
    }));
  }
  // Private operator references only. A row is not a delivery receipt.
  privateHandoffs(limit = 100, after = 0) {
    validatePage(limit, after);
    return this.db.prepare(`
      SELECT id,issue,revision,updatedAt,authority,record FROM github_opening_reviews
      WHERE verdict='security' AND id>? ORDER BY id LIMIT ?
    `).all(after, limit).map((r) => ({
      id: Number(r.id),
      issue: Number(r.issue),
      revision: Number(r.revision),
      updatedAt: String(r.updatedAt),
      authority: String(r.authority),
      record: Number(r.record),
    }));
  }
  openingProof(issue: number) {
    // Verified answers and our own lifecycle receipts can advance metadata
    // without authorizing any change to the original report.
    const row = this.db.prepare(`
      SELECT g.revision,g.updatedAt,g.state,g.assigned,m.contentDigest AS manual,
        r.id,r.authority,r.record,r.contentDigest,r.reportDigest
      FROM github_intake g
      LEFT JOIN github_manual_reviews m ON m.issue=g.issue AND m.revision=(
        SELECT max(revision) FROM github_manual_reviews WHERE issue=g.issue AND revision<=g.revision)
      LEFT JOIN github_opening_reviews r ON r.issue=g.issue AND r.revision<=g.revision AND r.verdict='normal'
      WHERE g.issue=? AND g.pending=0 AND (m.issue IS NOT NULL OR r.issue IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE issue=g.issue AND hold='security')`)
      .get(issue);
    if (!row) return;
    const common = {
      issue,
      revision: Number(row.revision),
      updatedAt: String(row.updatedAt),
      state: String(row.state),
      assigned: row.assigned === 1,
    };
    if (row.manual !== null) {
      return {
        ...common,
        source: "manual" as const,
        id: "manual/" + issue + "/" + row.revision,
        contentDigest: String(row.manual),
      };
    }
    return {
      ...common,
      source: "automatic" as const,
      reportDigest: row.reportDigest === null
        ? undefined
        : String(row.reportDigest),
      id: "automatic/" + row.id + "/" + row.revision,
      authority: String(row.authority),
      record: Number(row.record),
      contentDigest: String(row.contentDigest),
    };
  }
  // Only repair a missing close when all signed notices agree on the
  // preceding intake revision and the closure instant. Never resume here.
  earlyClosureTarget(issue: number) {
    const row = this.db.prepare(
      `SELECT g.revision,g.updatedAt,j.attempt,r.revision AS modeRevision,min(e.closed_at) AS closedAt
      FROM github_intake g JOIN jobs j USING(issue)
      JOIN github_early_followups e USING(issue)
      JOIN settings s ON s.id=1 JOIN mode_revision r ON r.id=s.id
      WHERE g.issue=? AND g.tracked=1 AND g.pending=0 AND g.state='open'
      AND ((j.stage='queued' AND j.hold IS NULL) OR (j.stage='blocked' AND j.hold='github-check'))
      AND s.mode='running'
      GROUP BY g.issue HAVING min(e.prior)=g.revision AND max(e.prior)=g.revision
      AND min(e.closed_at)=max(e.closed_at)`,
    ).get(issue);
    if (
      !row || !timestamp(row.closedAt) || !timestamp(row.updatedAt) ||
      row.closedAt < row.updatedAt
    ) return;
    return {
      issue,
      revision: Number(row.revision),
      modeRevision: Number(row.modeRevision),
      attempt: Number(row.attempt),
      closedAt: row.closedAt,
    };
  }
  stageClosure(
    target: NonNullable<ReturnType<GitHubIntake["earlyClosureTarget"]>>,
    state: IssueState,
    closedAt: string | undefined,
  ) {
    return this.tx(() => {
      const latest = this.earlyClosureTarget(target.issue);
      if (
        !latest || latest.revision !== target.revision ||
        latest.modeRevision !== target.modeRevision ||
        latest.attempt !== target.attempt ||
        latest.closedAt !== target.closedAt || closedAt !== target.closedAt ||
        state.issue !== target.issue || state.state !== "closed" ||
        !timestamp(state.updatedAt) || state.updatedAt < closedAt
      ) return false;
      this.deferSnapshot(this.job(target.issue)!, state, "closure-check");
      this.followups.bindClosure(target.issue, target.revision + 1, closedAt);
      return true;
    });
  }
  matchesClosure(
    issue: number,
    revision: number,
    closedAt: string | undefined,
    required: boolean,
  ) {
    const bound = this.db.prepare(
      "SELECT closed_at FROM github_followup_closures WHERE issue=? AND intake=?",
    ).get(issue, revision);
    return bound
      ? timestamp(closedAt) && bound.closed_at === closedAt
      : !required;
  }
  // Reclassification can arrive while a stop is already planned. Keep the
  // original approval immutable and commit withdrawal, private referral and
  // any change to the stop plan together.
  quarantineAutomatic(
    proofId: string,
    finding: {
      issue: number;
      revision: number;
      authority: string;
      record: number;
      contentDigest: string;
      verdict: string;
    },
    target?: ActiveTarget,
  ) {
    const { issue, revision, authority, record, contentDigest, verdict } =
      finding;
    if (
      verdict !== "security" || !Number.isSafeInteger(record) || record <= 0 ||
      typeof contentDigest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(contentDigest)
    ) return false;
    return this.tx(() => {
      const proof = this.openingProof(issue);
      const job = this.job(issue);
      if (
        !job || proof?.source !== "automatic" || proof.id !== proofId ||
        authority !== proof.authority || revision !== proof.revision
      ) return false;
      if (target) {
        const active = this.activeTarget();
        if (
          !active || active.issue !== issue ||
          active.attempt !== target.attempt ||
          active.revision !== target.revision ||
          active.modeRevision !== target.modeRevision ||
          active.updatedAt !== target.updatedAt
        ) return false;
      }
      this.db.prepare(
        "INSERT INTO github_opening_revocations VALUES(?,?,?,?,?)",
      ).run(issue, revision, authority, record, contentDigest);
      if (job.stage === "working") this.suspend(job);
      this.db.prepare("DELETE FROM github_waits WHERE issue=?").run(issue);
      this.db.prepare(
        "UPDATE operations SET withdrawn=1 WHERE issue=? AND receipt IS NULL",
      ).run(issue);
      this.db.prepare(
        "UPDATE github_intake SET revision=revision+1,action='private-check',pending=1 WHERE issue=?",
      ).run(issue);
      // A failed referral must not undo suspension or restore the prior
      // approval. Only an explicit quarantine can complete the pending case.
      this.db.exec("SAVEPOINT private_registration");
      try {
        this.db.prepare(
          `UPDATE jobs SET stage=CASE WHEN stage='working' THEN stage ELSE 'blocked' END,
          hold='security',reason='security',expected=NULL WHERE issue=?`,
        ).run(issue);
        this.requireReferral(issue);
        this.db.prepare("UPDATE github_intake SET pending=0 WHERE issue=?").run(
          issue,
        );
        this.db.exec("RELEASE private_registration");
      } catch {
        this.db.exec(
          "ROLLBACK TO private_registration; RELEASE private_registration",
        );
      }
      const result = this.get(issue) ? "private-check" : "security";
      const before = JSON.stringify({ issue, revision });
      this.log(
        issue,
        "intake-reviewed",
        JSON.stringify({ revision: revision + 1, result }),
      );
      this.db.prepare(
        "INSERT INTO audit(actor,action,before,after,allowed) VALUES('automatic/intake','classify',?,?,1)",
      ).run(before, result);
      return true;
    });
  }
  private requireReferral(issue: number) {
    if (
      !this.db.prepare(
        "SELECT 1 FROM private_referrals r JOIN jobs j USING(issue) WHERE r.issue=? AND j.hold='security'",
      ).get(issue)
    ) throw Error("Private referral unavailable");
  }
  activeReviewPending() {
    return !!this.db.prepare(
      `SELECT 1 FROM github_intake g JOIN jobs j USING(issue)
      WHERE g.pending=1 AND g.tracked=1 AND g.action IN ('active-check','unavailable','private-check')
      AND j.hold IS NOT 'security' LIMIT 1`,
    ).get();
  }
  activeTarget(): ActiveTarget | undefined {
    const row = this.db.prepare(
      `SELECT j.issue,j.attempt,g.revision,g.updatedAt,r.revision AS modeRevision
      FROM jobs j JOIN github_intake g USING(issue)
      JOIN settings s ON s.id=1 JOIN mode_revision r ON r.id=s.id
      WHERE j.stage='working' AND j.hold IS NULL AND g.tracked=1
      AND g.state='open' AND g.assigned=0 AND g.pending=0 AND s.mode IN ('running','paused')
      AND NOT EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=j.issue)`,
    ).get();
    return row && timestamp(row.updatedAt) ? row as ActiveTarget : undefined;
  }
  checkActive(
    target: ActiveTarget,
    observation:
      | {
        state: IssueState;
        digest: string | null | undefined;
        closedAt?: string;
      }
      | null,
  ) {
    return this.tx(() => {
      const active = this.activeTarget();
      if (
        !active || active.issue !== target.issue ||
        active.attempt !== target.attempt ||
        active.modeRevision !== target.modeRevision ||
        active.revision !== target.revision ||
        active.updatedAt !== target.updatedAt
      ) return "waiting" as const;
      const { issue } = active;
      const job = this.job(issue)!;
      if (!observation) {
        // Missing or inaccessible is not evidence of closure. Keep the last
        // verified state and withhold work until an operator checks again.
        this.db.prepare(
          `UPDATE github_intake SET pending=1,revision=revision+1,action='unavailable' WHERE issue=?`,
        ).run(issue);
        this.suspend(job);
        return "unconfirmed" as const;
      }
      const { state, digest } = observation;
      if (
        state.issue !== issue || !timestamp(state.updatedAt) ||
        state.updatedAt < active.updatedAt ||
        (state.state !== "open" && state.state !== "closed") ||
        typeof state.assigned !== "boolean"
      ) return "waiting" as const;
      const expected = this.expectedReport(issue);
      if (
        state.state === "open" && !state.assigned &&
        (expected === undefined
          ? state.updatedAt === active.updatedAt
          : expected === digest)
      ) return "processed" as const;
      this.deferSnapshot(job, state, "active-check");
      const closedAt = observation.closedAt;
      if (
        state.state === "closed" && timestamp(closedAt) &&
        closedAt >= active.updatedAt && closedAt <= state.updatedAt
      ) {
        this.followups.bindClosure(issue, active.revision + 1, closedAt);
      }
      return "unconfirmed" as const;
    });
  }
  private expectedReport(issue: number) {
    const proof = this.openingProof(issue);
    return proof?.source === "manual"
      ? proof.contentDigest
      : proof?.reportDigest;
  }
  approvedVersion(issue: number): string | null {
    const row = this.db.prepare(
      `SELECT g.updatedAt FROM github_intake g JOIN jobs j USING(issue)
      WHERE issue=? AND g.tracked=1 AND g.pending=0 AND g.assigned=0
        AND g.state='open' AND j.hold IS NOT 'security'
        AND NOT EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=g.issue)`,
    ).get(issue);
    return timestamp(row?.updatedAt) ? row.updatedAt : null;
  }
  restricted(issue: number) {
    return !!this.db.prepare(`SELECT 1 FROM github_intake g WHERE issue=?
      AND (pending=1 OR assigned=1 OR state='closed' OR
        EXISTS(SELECT 1 FROM jobs WHERE issue=g.issue AND hold='security') OR
        EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=g.issue))`)
      .get(issue);
  }
  // Stop publications before handing a suspect reply to the existing intake
  // quarantine. A crash between these commits leaves the issue hidden.
  quarantineAnswer(candidate: AnswerCandidate) {
    return this.quarantineComment(
      candidate.issue,
      () => this.answers.matches(candidate),
    );
  }
  quarantineFollowup(target: ClosedTarget, comment: number) {
    const { issue } = target;
    return this.quarantineComment(issue, () => {
      const candidate = this.followups.get(comment);
      return candidate?.issue === issue && candidate.intake === target.intake &&
        this.followups.revision(issue, target.intake) ===
          target.followupRevision &&
        !!this.db.prepare(`SELECT 1 FROM mode_revision WHERE id=1 AND revision=?
          AND (SELECT max(id) FROM history WHERE issue=?)=?`).get(
          target.modeRevision,
          issue,
          target.revision,
        );
    });
  }
  private quarantineComment(issue: number, matches: () => boolean) {
    const revision = this.tx(() => {
      if (!matches()) return;
      this.db.prepare(`UPDATE jobs SET stage='blocked',hold='security',
        reason='security',expected=NULL WHERE issue=?`).run(issue);
      this.db.prepare(
        "UPDATE operations SET withdrawn=1 WHERE issue=? AND receipt IS NULL",
      ).run(issue);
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
  stageBacklog(items: readonly IssueState[], mode?: number) {
    return this.stageBacklogPage(items, mode)?.added ?? null;
  }
  stageBacklogPage(
    items: readonly (IssueState & { manualDigest?: string | null })[],
    mode?: number,
  ) {
    return this.tx(() => {
      if (
        mode !== undefined &&
        !this.db.prepare(
          `SELECT 1 FROM mode_revision r JOIN settings s USING(id)
        WHERE r.id=1 AND r.revision=? AND s.mode='running'`,
        ).get(mode)
      ) return null;
      let added = 0, held = 0;
      for (const item of items) {
        const { issue, assigned, state, updatedAt } = item;
        if (
          !Number.isSafeInteger(issue) || issue < 1 || state !== "open" ||
          typeof assigned !== "boolean" || !timestamp(updatedAt)
        ) {
          throw Error("Invalid backlog item");
        }
        const job = this.job(issue);
        if (job) {
          // A changed report or assignment can arrive before its webhook.
          // Only suspend. Never release, replace pending evidence or reopen.
          if (
            (assigned || item.manualDigest !== undefined) &&
            job.stage !== "closed" && job.hold !== "security" &&
            job.hold !== "assigned" && !this.restricted(issue)
          ) {
            const baseline = this.approvedVersion(issue);
            if (baseline && updatedAt < baseline) continue;
            const expected = assigned ? undefined : this.expectedReport(issue);
            if (
              assigned ||
              (expected !== undefined && expected !== item.manualDigest)
            ) {
              this.deferSnapshot(job, item);
              held++;
            }
          }
          continue;
        }
        if (this.db.prepare("SELECT 1 FROM inbox WHERE issue=?").get(issue)) {
          continue;
        }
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
      return { added, held };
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
    this.deferSnapshot(job, snapshot);
    return true;
  }
  private deferSnapshot(
    job: Job,
    snapshot: IssueState,
    action: "preflight" | "active-check" | "closure-check" = "preflight",
  ) {
    const { issue, assigned, state, updatedAt } = snapshot;
    if (state === "closed") this.transition(issue, "closed", updatedAt);
    this.db.prepare(
      `INSERT INTO github_intake
       (issue,revision,action,updatedAt,state,assigned,tracked,pending)
       VALUES(?,1,?,?,?,?,1,1)
       ON CONFLICT(issue) DO UPDATE SET revision=revision+1,action=excluded.action,
       updatedAt=excluded.updatedAt,state=excluded.state,assigned=excluded.assigned,
       tracked=1,pending=1`,
    ).run(issue, action, updatedAt, state, Number(assigned));
    this.suspend(job);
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
  observe(n: Notice, expectedRevision?: number) {
    const { issue, delivery, action, updatedAt, state, assigned } = n;
    if (
      !Number.isSafeInteger(issue) || issue <= 0 || !actions.includes(action) ||
      (n.closedAt !== undefined &&
        (!timestamp(n.closedAt) || n.closedAt > updatedAt)) ||
      !timestamp(updatedAt) || !delivery.trim() || delivery.length > 128 ||
      typeof assigned !== "boolean" || !["open", "closed"].includes(state)
    ) return false;
    return this.tx(() => {
      const current = this.job(issue);
      if (
        current?.hold === "security" ||
        this.get(issue)?.action === "private-check"
      ) return false;
      if (
        expectedRevision !== undefined &&
        !this.db.prepare(
          "SELECT 1 FROM github_intake WHERE issue=? AND revision=? AND pending=0",
        ).get(issue, expectedRevision)
      ) return false;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          delivery,
          issue,
        ).changes
      ) return false;
      const old = this.db.prepare("SELECT * FROM github_intake WHERE issue=?")
        .get(issue);
      const waiting = this.db.prepare(
        "SELECT backlog,assigned FROM inbox WHERE issue=?",
      ).get(
        issue,
      );
      // The list sweep can win the race with the first signed delivery.
      // Advance the revision so an in-flight backlog decision cannot commit.
      if (
        action === "opened" && !current && waiting?.backlog === 1 &&
        old?.action === "backlog" && old.revision === 1 && old.pending === 1 &&
        old.tracked === 1 && old.state === "open" && state === "open" &&
        old.updatedAt === updatedAt && old.assigned === Number(assigned) &&
        old.assigned === waiting.assigned
      ) {
        this.db.prepare("UPDATE inbox SET backlog=0 WHERE issue=?").run(issue);
        this.db.prepare(
          "UPDATE github_intake SET revision=2,action='backlog-opened' WHERE issue=?",
        ).run(issue);
        return true;
      }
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
      const continued = old?.pending === 1 && old.state === "closed" &&
        (retain || (state === "closed" && n.closedAt !== undefined &&
          ["closed", "edited", "assigned", "unassigned"].includes(action))) &&
        this.followups.advancePending(
          issue,
          revision - 1,
          retain ? undefined : n.closedAt,
        );
      if (!continued && !retain && action === "closed" && state === "closed") {
        this.followups.bindClosure(issue, revision, n.closedAt ?? updatedAt);
      }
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
      this.suspend(current);
      return true;
    });
  }

  private suspend(current: Job) {
    const { issue } = current;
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
  }

  // Manual quarantine does not require a public API read. Automation has
  // additional constraints and commits its evidence with the classification.
  confirm(
    issue: number,
    revision: number,
    decision: "normal" | "security",
    snapshot?: IssueState & { closedAt?: string },
    opening?: OpeningProof,
    manualDigest?: string,
  ): Result {
    return this.tx<Result>(() => {
      const row = this.db.prepare(
        "SELECT * FROM github_intake WHERE issue=? AND tracked=1 AND pending=1",
      ).get(issue);
      if (!row || row.revision !== revision) return "stale";
      if (!this.openingClaims.permits(issue, revision, decision, opening)) {
        return "stale";
      }
      const current = this.job(issue);
      const confidential = decision === "security";
      if (
        !confidential &&
        (current?.hold === "security" || row.action === "answer" ||
          row.action === "private-check")
      ) return "stale";
      let cancelledClose: number | undefined;
      if (current?.stage === "working" && !confidential) return "stopping";
      if (!confidential) {
        if (
          (row.action === "closure-check" && !manualDigest) ||
          ((row.action === "active-check" || manualDigest !== undefined ||
            snapshot?.closedAt !== undefined) &&
            !this.matchesClosure(
              issue,
              revision,
              snapshot?.closedAt,
              row.action === "closure-check",
            ))
        ) return "stale";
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
      if (manualDigest !== undefined) {
        if (
          opening || confidential || !snapshot ||
          typeof manualDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(manualDigest)
        ) return "stale";
        this.db.prepare(`INSERT INTO github_manual_reviews
          (issue,revision,updatedAt,state,assigned,contentDigest) VALUES(?,?,?,?,?,?)`)
          .run(
            issue,
            revision,
            snapshot.updatedAt,
            snapshot.state,
            Number(snapshot.assigned),
            manualDigest,
          );
      }
      if (opening) {
        if (
          current ||
          !this.db.prepare(
            "SELECT 1 FROM github_first_openings WHERE issue=? AND revision=?",
          ).get(issue, revision) ||
          row.state !== "open" ||
          !snapshot || snapshot.issue !== issue || snapshot.state !== "open" ||
          !timestamp(snapshot.updatedAt) ||
          snapshot.updatedAt !== row.updatedAt ||
          typeof snapshot.assigned !== "boolean" ||
          Number(snapshot.assigned) !== row.assigned ||
          typeof opening.authority !== "string" ||
          !/^[\w.:-]{1,100}$/.test(opening.authority) ||
          !Number.isSafeInteger(opening.record) || opening.record <= 0 ||
          typeof opening.contentDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(opening.contentDigest) ||
          (opening.reportDigest !== undefined &&
            (confidential || typeof opening.reportDigest !== "string" ||
              !/^sha256:[a-f0-9]{64}$/.test(opening.reportDigest))) ||
          !this.db.prepare(`INSERT OR IGNORE INTO github_opening_reviews
            (issue,revision,updatedAt,assigned,authority,record,contentDigest,verdict,reportDigest)
            SELECT ?,?,?,?,?,?,?,?,? FROM inbox WHERE issue=? AND assigned=? AND backlog=0
              AND (SELECT mode FROM settings WHERE id=1)='running'
              AND (SELECT revision FROM mode_revision WHERE id=1)=?`)
            .run(
              issue,
              revision,
              snapshot.updatedAt,
              Number(snapshot.assigned),
              opening.authority,
              opening.record,
              opening.contentDigest,
              decision,
              opening.reportDigest ?? null,
              issue,
              Number(snapshot.assigned),
              opening.modeRevision,
            ).changes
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
      if (confidential) this.requireReferral(issue);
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
          opening ? "automatic/intake" : "local/intake",
          "classify",
          JSON.stringify({ issue, revision }),
          result,
        );
      this.openingClaims.finish(issue);
      return result;
    });
  }
}
export function pendingIntake(
  db: DatabaseSync,
  limit: number,
  after: number,
  manualOnly: boolean,
) {
  validatePage(limit, after);
  return db.prepare(
    `SELECT g.issue,g.revision,g.action,g.updatedAt,m.issue IS NOT NULL AS deferred
       FROM github_intake g ${
      manualOnly ? "JOIN" : "LEFT JOIN"
    } github_opening_manual m
       ON m.issue=g.issue AND m.revision<=g.revision
       WHERE g.pending=1 AND g.tracked=1 AND g.issue>? ORDER BY g.issue LIMIT ?`,
  ).all(after, limit).map((
    { deferred, ...row },
  ): Pending & { manualReview?: true } => ({
    ...row as Pending,
    ...(deferred === 1 ? { manualReview: true } : {}),
  }));
}
