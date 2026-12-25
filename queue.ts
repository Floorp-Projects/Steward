import { formalExpired, type FormalWindow } from "./formal_window.ts";
import { PriorityReviews } from "./priority_monitor.ts";
import { DeliveryReviews } from "./delivery_review.ts";
import { DashboardHours } from "./dashboard_hours.ts";
import {
  preserveHold,
  quotaHold,
  savedStopPlan,
  workspaceCause,
  workspaceRecovery,
} from "./stop_policy.ts";
import { resultOriginDigest } from "./artifact_origins.ts";
import { managedPublication } from "./github_branch_evidence.ts";
import {
  currentManagedClaim,
  retirementDigest,
  retirementReview,
  startEvidence,
} from "./workspace_evidence.ts";
import {
  lastProposal,
  readyFollowups,
  unconfirmedClosures,
  visibleEarlyFollowups,
} from "./github_followups.ts";
import {
  type RetirementWait,
  retirementWaitLabels,
  type WorkspaceStop,
} from "./ui/workspace_stop.ts";
import { FormalWaits, qaWait } from "./formal_wait.ts";
import {
  type CommandReceipt,
  readDecision,
  saveDecision,
} from "./discord_command_receipts.ts";
import { ServiceObservations, tryObservation } from "./service_observations.ts";
import { IntakeWriter } from "./intake_writer.ts";
import { ServiceProgress } from "./service_progress.ts";
import { auditReason, type Denial } from "./ui/audit.ts";
import { ContractObservations, type ContractQuota } from "./contract_quota.ts";
import { knowledgeSource } from "./knowledge_source.ts";
import { AgingAlerts } from "./aging_alerts.ts";
import { JiraWorkflowStore } from "./jira_workflow_store.ts";
import { FailureReviews } from "./failure_review.ts";
import { Outbox, type Target } from "./outbox.ts";
import { RoleLedger } from "./role_ledger.ts";
import { OutcomeLedger } from "./outcome_metrics.ts";
import { GitHubIntake, timestamp } from "./github_intake.ts";
import type { AnswerProof } from "./github_answer_store.ts";
import type { IssueState } from "./github_reader.ts";
import {
  type Locale,
  mergedNotice,
  type Resolution,
  resolutionNotice,
} from "./public_reply.ts";
import { DatabaseSync } from "node:sqlite";

export type ClosedTarget = NonNullable<ReturnType<Queue["closedTarget"]>>;
export function sameClosedTarget(a: ClosedTarget, b: ClosedTarget) {
  return a.issue === b.issue && a.revision === b.revision &&
    a.modeRevision === b.modeRevision &&
    a.intake === b.intake && a.updatedAt === b.updatedAt &&
    a.closedAt === b.closedAt &&
    a.ownedEvent === b.ownedEvent && a.followupRevision === b.followupRevision;
}
type SessionPointer = { session: string; ref: string; attempt: number };
type SessionWrite =
  | {
    kind: "checkpoint";
    prior: string;
    revision: number;
    modeRevision: number;
  }
  | { kind: "new" | "load"; prior: SessionPointer | undefined };
export const REPO = "Floorp-Projects/Floorp";
const knowledgeStatuses = [
  "hypothesis",
  "verified",
  "approved",
  "obsolete",
  "conflict",
] as const;
export type Stage =
  | "queued"
  | "working"
  | "qa"
  | "blocked"
  | "review"
  | "reporter"
  | "closed";
export interface ClaimCandidate {
  intakeRevision: number;
  issue: number;
  revision: number;
  modeRevision: number;
  updatedAt: string | null;
  recheck: number;
}
export interface Job {
  issue: number;
  stage: Stage;
  failures: number;
  hold: string | null;
  backlog: number;
  priority: number;
  manual: number | null;
  attempt: number;
  sha: string | null;
  expected: string | null;
  checkpoint: string | null;
  reason: string | null;
}
export interface Result {
  sha: string;
  mode: "trial" | "shadow" | "enforce";
  ci: "pending" | "passed" | "failed";
  qa: "pending" | "partial" | "failed" | "passed";
  evidenceVerified: boolean;
  regressionVerified: boolean;
  reviewClear: boolean;
  run: string;
  holdReason?: string;
  evidence?: unknown;
}
export function parseIssue(payload: unknown) {
  if (!payload || typeof payload !== "object") return null;
  const e = payload as {
    action?: unknown;
    repository?: { full_name?: unknown };
    issue?: { number?: unknown; state?: unknown; pull_request?: unknown };
  };
  const n = e.issue?.number;
  if (
    e.repository?.full_name !== REPO || e.action !== "opened" ||
    e.issue?.state !== "open" || e.issue.pull_request !== undefined ||
    typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0
  ) return null;
  return n;
}

type Reject = (reason: Denial) => false;
function pendingTransition(event: "closed" | "reopened") {
  const stage = event === "closed" ? "closed" : "queued";
  return `(j.stage='${stage}' AND j.hold IS NULL AND EXISTS(SELECT 1 FROM operations o
           WHERE o.issue=j.issue AND o.target='github' AND o.event='${event}'
           AND o.receipt IS NULL AND o.withdrawn=0))`;
}
// Presentation only. These reasons do not grant workspace recovery.
const roleStops = new Map<string, WorkspaceStop>([
  ["role handoff unconfirmed", "dispatch"],
  ["role preparation unconfirmed", "preparation"],
  ["role execution unconfirmed", "execution"],
  ["role flow cancelled", "cancelled"],
  ["role evidence unconfirmed", "evidence"],
  ["invalid role assignment", "assignment"],
  ["independent checker required", "checker"],
  ["knowledge authorization unavailable", "knowledgeUnavailable"],
  ["knowledge authorization changed", "knowledgeChanged"],
  ["workspace checkpoint unconfirmed", "checkpoint"],
  ["workspace handoff unavailable", "handoff"],
  ["triage incomplete", "triage"],
  ["investigation incomplete", "investigation"],
  ["reproduction unconfirmed", "reproduction"],
  ["change unconfirmed", "change"],
  ["verification incomplete", "verification"],
  ["review incomplete", "review"],
  ["role sequence incomplete", "sequence"],
  ["invalid conflict receipt", "conflict"],
  ["invalid knowledge reference", "reference"],
  ["invalid decision request", "decision"],
  ["workspace owner unconfirmed", "ownership"],
]);
// Never expose the raw stop plan, checkpoint or an arbitrary driver error.
function workspaceStop(reason: unknown): WorkspaceStop | undefined {
  switch (reason) {
    case "workspace profile changed":
      return "profile";
    case "network not permitted":
      return "network";
    case "resource limit exceeded":
      return "resource";
    case "resource policy unconfirmed":
      return "measurement";
    case "workspace ownership unconfirmed":
      return "ownership";
    default:
      return workspaceCause(reason) ??
        (typeof reason === "string" ? roleStops.get(reason) : undefined);
  }
}
export type ScheduleGuard = FormalWindow & {
  revision: number;
  modeRevision: number;
};
type CheckPin = { runId: number; attempt: number };
type CheckChange = { name: string; prior: CheckPin; next: CheckPin };
// Retries share a run ID. A different workflow or subject for the same
// repository/run is conflicting evidence, including after a process restart.
const ambiguousRun = `EXISTS(SELECT 1 FROM workflow_attempts conflict
 WHERE conflict.repository=pin.repository AND conflict.run=pin.run
 AND (conflict.workflow<>pin.workflow OR conflict.pr<>pin.pr OR conflict.sha<>pin.sha))`;
// One database for one repository. Only trusted adapters may call mutations.
export class Queue {
  private db: DatabaseSync;
  readonly outbox: Outbox;
  readonly deliveryReviews: DeliveryReviews;
  readonly priorities: PriorityReviews;
  readonly progress: ServiceProgress;
  readonly observations: ServiceObservations;
  readonly formalWaits: FormalWaits;
  readonly hours: DashboardHours;
  readonly failureReviews: FailureReviews;
  readonly jira: JiraWorkflowStore;
  readonly github: GitHubIntake;
  readonly intakeWriter: IntakeWriter;
  readonly roles: RoleLedger;
  readonly contracts: ContractObservations;
  readonly agingAlerts: AgingAlerts;
  readonly outcomes: OutcomeLedger;
  // When passed a validated open connection, Queue takes ownership of it.
  constructor(path: string | DatabaseSync = ":memory:", readonly limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw Error("Invalid failure limit");
    }
    this.db = typeof path === "string" ? new DatabaseSync(path) : path;
    this.intakeWriter = new IntakeWriter(this.db);
    this.db.exec(`
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS jobs(
      seq INTEGER PRIMARY KEY, issue INTEGER UNIQUE NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('queued','working','qa','blocked','review')),
      backlog INTEGER NOT NULL, priority INTEGER NOT NULL DEFAULT 3, manual INTEGER,
      attempt INTEGER NOT NULL DEFAULT 0, sha TEXT, expected TEXT, checkpoint TEXT, reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_worker ON jobs(stage) WHERE stage='working';
    CREATE TABLE IF NOT EXISTS workflow_attempts(
      repository INTEGER, workflow INTEGER, pr INTEGER, sha TEXT, run INTEGER,
      attempt INTEGER NOT NULL CHECK(attempt>0),
      PRIMARY KEY(repository,workflow,pr,sha,run)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS workflow_run_origin ON workflow_attempts(repository,run);
    CREATE INDEX IF NOT EXISTS workflow_pin ON workflow_attempts(pr,sha,run);
    CREATE TABLE IF NOT EXISTS workflow_nonpassing(
      repository INTEGER, workflow INTEGER, pr INTEGER, sha TEXT, run INTEGER,
      attempt INTEGER NOT NULL CHECK(attempt>0),
      PRIMARY KEY(repository,workflow,pr,sha,run)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS workflow_run_counts(
      repository INTEGER, workflow INTEGER, pr INTEGER, sha TEXT,
      total INTEGER NOT NULL CHECK(total>0),
      PRIMARY KEY(repository,workflow,pr,sha)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS github_artifact_origins(
      repository INTEGER, artifact INTEGER, workflow INTEGER NOT NULL,
      head_repository INTEGER NOT NULL, sha TEXT NOT NULL, run INTEGER NOT NULL,
      attempt INTEGER NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY(repository,artifact)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS history(
      id INTEGER PRIMARY KEY, issue INTEGER NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL,
      ts TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS history_revision ON history(issue,id DESC);
    CREATE TABLE IF NOT EXISTS signals(issue INTEGER, token TEXT, PRIMARY KEY(issue,token));
    CREATE TABLE IF NOT EXISTS inbox(issue INTEGER PRIMARY KEY, assigned INTEGER, received TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,issue INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS webhook_receipts(
      delivery TEXT PRIMARY KEY REFERENCES deliveries(id), digest TEXT NOT NULL CHECK(length(digest)=64));
    CREATE TABLE IF NOT EXISTS discord_commands(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS discord_decisions(message TEXT PRIMARY KEY,binding TEXT NOT NULL UNIQUE,audit INTEGER NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS human_state(issue INTEGER PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY,mode TEXT NOT NULL);
    INSERT OR IGNORE INTO settings VALUES(1,'running');
    CREATE TABLE IF NOT EXISTS mode_revision(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO mode_revision VALUES(1,0);
    CREATE TRIGGER IF NOT EXISTS advance_mode AFTER UPDATE OF mode ON settings
    BEGIN UPDATE mode_revision SET revision=revision+1 WHERE id=1; END;
    CREATE TABLE IF NOT EXISTS interrupted_quota(
      issue INTEGER PRIMARY KEY,attempt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS failure_signals(issue INTEGER,condition TEXT,PRIMARY KEY(issue,condition));
    CREATE TABLE IF NOT EXISTS plans(issue INTEGER,run TEXT,plan TEXT,PRIMARY KEY(issue,run));
    CREATE TABLE IF NOT EXISTS qa_schedule_waits(
      issue INTEGER NOT NULL,sha TEXT NOT NULL,plan TEXT NOT NULL,PRIMARY KEY(issue,sha));
    CREATE TABLE IF NOT EXISTS case_records(
      issue INTEGER NOT NULL,attempt INTEGER NOT NULL,kind TEXT NOT NULL,record TEXT NOT NULL,
      PRIMARY KEY(issue,attempt,kind));
    CREATE TABLE IF NOT EXISTS stops(issue INTEGER PRIMARY KEY,attempt INTEGER,plan TEXT);
    CREATE TABLE IF NOT EXISTS retirement_wait(issue INTEGER PRIMARY KEY,attempt INTEGER NOT NULL,
      step TEXT NOT NULL CHECK(step IN ('inventory','receipt','empty','release')));
    CREATE TRIGGER IF NOT EXISTS clear_retirement_on_plan AFTER INSERT ON stops
      BEGIN DELETE FROM retirement_wait WHERE issue=NEW.issue; END;
    CREATE TRIGGER IF NOT EXISTS clear_retirement_on_release AFTER DELETE ON stops
      BEGIN DELETE FROM retirement_wait WHERE issue=OLD.issue; END;
    CREATE TABLE IF NOT EXISTS workspace_manager_binding(id INTEGER PRIMARY KEY CHECK(id=1),lineage TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_claims(
       generation TEXT PRIMARY KEY, outcome TEXT CHECK(outcome IN ('exited','never-started')));
    CREATE UNIQUE INDEX IF NOT EXISTS managed_owner ON managed_claims(1) WHERE outcome IS NULL;
    CREATE TABLE IF NOT EXISTS workspace_retirements(generation TEXT PRIMARY KEY,digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_starts(
      issue INTEGER NOT NULL,attempt INTEGER NOT NULL,PRIMARY KEY(issue,attempt));
    CREATE TABLE IF NOT EXISTS github_rechecks(
      issue INTEGER PRIMARY KEY, github_revision INTEGER NOT NULL,
      status INTEGER NOT NULL CHECK(status IN (404,410)),
      retry_at INTEGER NOT NULL, generation INTEGER NOT NULL, yielded INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS knowledge(id INTEGER PRIMARY KEY,issue INTEGER,feature TEXT,status TEXT,source TEXT,actor TEXT,summary TEXT);
    CREATE INDEX IF NOT EXISTS knowledge_order ON knowledge(feature,id);
    CREATE INDEX IF NOT EXISTS knowledge_audit ON history(issue,detail) WHERE event='knowledge';
    CREATE TABLE IF NOT EXISTS sessions(issue INTEGER,role TEXT,session TEXT UNIQUE, ref TEXT,attempt INTEGER,PRIMARY KEY(issue,role));
    CREATE TABLE IF NOT EXISTS published_changes(
      issue INTEGER NOT NULL,attempt INTEGER NOT NULL,ref TEXT NOT NULL UNIQUE,
      session TEXT NOT NULL,PRIMARY KEY(issue,attempt));
    CREATE TABLE IF NOT EXISTS retired_sessions(session TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS retire_replaced_session BEFORE UPDATE OF session ON sessions
      WHEN NEW.session<>OLD.session BEGIN
      INSERT OR IGNORE INTO retired_sessions VALUES(OLD.session);
    END;
    CREATE TRIGGER IF NOT EXISTS retire_removed_session BEFORE DELETE ON sessions BEGIN
      INSERT OR IGNORE INTO retired_sessions VALUES(OLD.session);
    END;
    CREATE TABLE IF NOT EXISTS single_use_sessions(session TEXT PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS current_roles ON sessions(issue,attempt,role);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, before TEXT, after TEXT, allowed INTEGER, ts TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS dashboard_commands(
      actor TEXT NOT NULL, id TEXT NOT NULL, action TEXT NOT NULL, intent TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('applied','forbidden','conflict')),
      PRIMARY KEY(actor,id)
    );
    `);
    this.tx(() => {
      // A legacy refusal alone cannot establish its reason.
      const columns = this.db.prepare("PRAGMA table_info(dashboard_commands)")
        .all();
      if (!columns.some((c) => c.name === "audit_id")) {
        this.db.exec(
          "ALTER TABLE dashboard_commands ADD COLUMN audit_id INTEGER",
        );
      }
      if (!columns.some((c) => c.name === "denial")) {
        this.db.exec("ALTER TABLE dashboard_commands ADD COLUMN denial TEXT");
      }
      if (
        !this.db.prepare("PRAGMA table_info(audit)").all().some((c) =>
          c.name === "reason"
        )
      ) {
        this.db.exec("ALTER TABLE audit ADD COLUMN reason TEXT");
      }
      if (this.db.prepare("PRAGMA user_version").get()?.user_version === 0) {
        this.db.exec(`
          ALTER TABLE jobs RENAME TO initial_jobs;
          CREATE TABLE jobs(
            seq INTEGER PRIMARY KEY, issue INTEGER UNIQUE NOT NULL,
            stage TEXT NOT NULL CHECK(stage IN ('queued','working','qa','blocked','review','reporter','closed')),
            backlog INTEGER NOT NULL, priority INTEGER NOT NULL DEFAULT 3, manual INTEGER,
            attempt INTEGER NOT NULL DEFAULT 0, sha TEXT, expected TEXT, checkpoint TEXT, reason TEXT,
            failures INTEGER NOT NULL DEFAULT 0, hold TEXT
          );
          INSERT INTO jobs SELECT *,0,NULL FROM initial_jobs;
          DROP TABLE initial_jobs;
          CREATE UNIQUE INDEX one_worker ON jobs(stage) WHERE stage='working';
          PRAGMA user_version=1;
        `);
      }
    });
    this.outbox = new Outbox(this.db);
    this.deliveryReviews = new DeliveryReviews(this, this.db);
    const scheduling = this.tx(() => ({
      progress: new ServiceProgress(this.db),
      priorities: new PriorityReviews(
        this.db,
        this,
        (fn) => this.tx(fn),
        (issue, priority, reason) =>
          this.changePriority(issue, priority, reason, "agent"),
      ),
    }));
    this.progress = scheduling.progress;
    this.priorities = scheduling.priorities;
    this.observations = new ServiceObservations(this.db);
    this.formalWaits = new FormalWaits(this.db);
    this.db.exec(`CREATE INDEX IF NOT EXISTS knowledge_reservation
      ON operations(json_extract(payload,'$.knowledgeId'))
      WHERE target='confluence' AND event='knowledge' AND json_valid(payload)`);
    this.hours = new DashboardHours(this.db);
    this.failureReviews = new FailureReviews(this, this.db);
    this.jira = new JiraWorkflowStore(this.db);
    // Earlier versions retained pending drafts after failed checks or merge.
    // Preserve uncertain attempts for lookup and leave suspended QA alone.
    this.db.exec(`UPDATE operations AS o SET withdrawn=1
      WHERE target='github' AND event='qa' AND withdrawn=0 AND receipt IS NULL
      AND (EXISTS(SELECT 1 FROM jobs j WHERE j.issue=o.issue AND
        (j.stage IN ('queued','closed') OR j.hold IN ('limit','unchanged')))
        OR EXISTS(SELECT 1 FROM operations later WHERE later.issue=o.issue
          AND later.target='github' AND later.event='qa' AND later.id>o.id))`);
    this.contracts = new ContractObservations(this.db, (fn) => this.tx(fn));
    this.agingAlerts = new AgingAlerts(
      this.db,
      this.outbox,
      (fn) => this.tx(fn),
    );
    this.roles = new RoleLedger(this, this.db, (fn) => this.tx(fn));
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS observed_sessions ON role_observations(session)",
    );
    this.outcomes = new OutcomeLedger(this, this.db);
    this.github = new GitHubIntake(
      this.db,
      (fn) => this.tx(fn),
      (issue) => this.get(issue),
      (issue, event, detail) => this.log(issue, event, detail),
    );
  }
  close() {
    this.db.close();
  }
  private inCommand = false;
  intakeReady() {
    return tryObservation(this.db, () => {
      // A reader can succeed while another process holds the only writer.
      // Probe admission without waiting or changing intake records.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.github.list(1);
        return true;
      } finally {
        this.db.exec("ROLLBACK");
      }
    }) === true;
  }
  private tx<T>(fn: () => T): T {
    if (this.inCommand || this.intakeWriter.writing) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private recordHistory(issue: number, event: string, detail: string) {
    const saved = this.db.prepare(
      "INSERT INTO history(issue,event,detail) VALUES(?,?,?)",
    ).run(issue, event, detail);
    if (saved.changes !== 1) throw Error("Missing job history");
    return Number(saved.lastInsertRowid);
  }
  private log(issue: number, event: string, detail = "") {
    const record = this.recordHistory(issue, event, detail);
    const transition = event === "closed" || event === "reopened"
      ? record
      : undefined;
    const j = this.get(issue)!;
    if (j.hold === "security") return;
    if (
      [
        "closed",
        "human-closed",
        "head",
        "expect",
        "check-rerun",
        "reinvestigate",
        "handoff",
        "review-change",
      ].includes(event)
    ) {
      this.outbox.withdrawReview(issue);
    }
    const targets: Target[] = ["jira", "confluence", "discord"];
    const priorClose = event === "reopened"
      ? this.outbox.supersedeClose(issue)
      : undefined;
    const proposal = event === "qa"
      ? this.caseRecord(j, "proposal")
      : undefined;
    const baseline = proposal && this.caseRecord(j, "baseline");
    if (baseline && proposal && proposal.sha === j.sha) {
      // Only reviewed, public summaries. Never copy decision notes or actors into a PR.
      const summary = {
        os: baseline.os,
        version: baseline.version,
        steps: baseline.steps,
        actual: baseline.actual,
        expected: baseline.expected,
        before: baseline.before,
        criteria: baseline.criteria,
        cause: proposal.cause,
        fix: proposal.fix,
        after: proposal.after,
        risks: proposal.risks,
        regression: proposal.regression,
      };
      this.outbox.reserve(
        issue,
        event,
        ["github"],
        JSON.stringify({ job: { sha: j.sha }, summary }),
      );
    } else if (["reporter", "qa", "closed"].includes(event) || priorClose) {
      targets.push("github");
    }
    this.outbox.reserve(
      issue,
      event,
      targets,
      JSON.stringify({ job: j, detail, priorClose, transition }),
    );
  }
  mode() {
    return String(this.db.prepare("SELECT mode FROM settings").get()!.mode);
  }
  modeRevision() {
    return Number(
      this.db.prepare("SELECT revision FROM mode_revision WHERE id=1").get()!
        .revision,
    );
  }
  setMode(mode: "running" | "paused" | "emergency") {
    this.db.prepare("UPDATE settings SET mode=?").run(mode);
  }
  // Consume the verified message ID in the same write transaction as the change.
  // Dashboard commands do not have Discord IDs.
  private firstMessage(id?: string) {
    return id === undefined || !!this.db.prepare(
      "INSERT OR IGNORE INTO discord_commands VALUES(?)",
    ).run(id).changes;
  }
  requestMode(
    mode: "running" | "paused" | "emergency",
    messageId?: string,
    revision?: number,
    reject: Reject = () => false,
  ) {
    return this.tx(() => {
      if (
        revision !== undefined && mode !== "emergency" &&
        revision !== this.modeRevision()
      ) return reject("stale");
      if (!this.firstMessage(messageId)) return reject("duplicate");
      if (
        this.mode() === "emergency" && (mode === "paused" ||
          (mode === "running" &&
            this.occupied()))
      ) return reject(mode === "running" ? "stopping" : "emergency");
      this.setMode(mode);
      return true;
    });
  }
  sessions() {
    return this.db.prepare("SELECT * FROM sessions").all();
  }
  caseRecord(
    job: Job,
    kind: "baseline" | "proposal",
  ): Record<string, unknown> | undefined {
    const row = this.db.prepare(
      "SELECT record FROM case_records WHERE issue=? AND attempt=? AND kind=?",
    )
      .get(job.issue, job.attempt, kind);
    return row ? JSON.parse(String(row.record)) : undefined;
  }
  // Internal only. case_record.ts selects and validates the fields before persistence.
  recordCase(
    job: Job,
    kind: "baseline" | "proposal",
    record: Record<string, unknown>,
  ): boolean {
    return this.tx(() => {
      const current = this.get(job.issue);
      if (
        current?.stage !== "working" || current.hold ||
        current.attempt !== job.attempt ||
        this.stopPlan(job) || this.mode() === "emergency" ||
        (kind !== "baseline" &&
          (kind !== "proposal" || !this.caseRecord(job, "baseline")))
      ) return false;
      const detail = JSON.stringify({ attempt: job.attempt, record });
      if (
        !this.db.prepare("INSERT OR IGNORE INTO case_records VALUES(?,?,?,?)")
          .run(job.issue, job.attempt, kind, JSON.stringify(record)).changes
      ) return false;
      this.recordHistory(job.issue, kind, detail);
      this.outbox.reserve(
        job.issue,
        kind,
        ["jira", "confluence"],
        JSON.stringify({ job: current, detail }),
      );
      return true;
    });
  }
  // The session pointer moves on every prompt. Keep the exact writer of
  // each reviewed change even after another implementation session opens.
  latestChange(issue: number) {
    const row = this.db.prepare(
      "SELECT attempt,ref,session FROM published_changes WHERE issue=? ORDER BY attempt DESC LIMIT 1",
    ).get(issue);
    if (!row) return;
    const { attempt, ref, session } = row;
    const prefix = "checkpoint/" + issue + "/" + String(attempt) +
      "/implement/sha256:";
    if (
      typeof attempt !== "number" || !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      typeof ref !== "string" ||
      !ref.startsWith(prefix) ||
      typeof session !== "string" || !session.trim() ||
      !/^[a-f0-9]{64}$/.test(ref.slice(prefix.length))
    ) return null;
    return { attempt, ref, session };
  }
  sessionPointer(issue: number, role: string): SessionPointer | undefined {
    const row = this.db.prepare(
      "SELECT session,ref,attempt FROM sessions WHERE issue=? AND role=?",
    ).get(issue, role);
    if (!row) return;
    if (
      typeof row.session !== "string" || typeof row.ref !== "string" ||
      typeof row.attempt !== "number"
    ) throw Error("Invalid session");
    return { session: row.session, ref: row.ref, attempt: row.attempt };
  }
  canLoadSession(issue: number, role: string, session: string) {
    return this.sessionPointer(issue, role)?.session === session &&
      this.allowedSession(issue, role, session);
  }
  private allowedSession(issue: number, role: string, session: string) {
    return !this.singleUseSession(session) &&
      !this.db.prepare(`SELECT 1 FROM retired_sessions WHERE session=?
      UNION ALL SELECT 1 FROM role_observations WHERE session=? AND (issue<>? OR role<>?) LIMIT 1`)
        .get(session, session, issue, role);
  }
  singleUseSession(session: string) {
    return !!this.db.prepare(
      "SELECT 1 FROM single_use_sessions WHERE session=?",
    ).get(session);
  }
  saveSession(
    job: Job,
    role: "triage" | "investigate" | "implement" | "verify" | "review",
    session: string,
    ref: string,
    singleUse = false,
    write?: SessionWrite,
  ) {
    return this.tx(() => {
      const j = this.get(job.issue);
      if (
        j?.stage !== "working" || j.attempt !== job.attempt ||
        this.mode() === "emergency" || this.stopPlan(job) || !session.trim() ||
        !ref.trim()
      ) throw Error("Inactive session");
      const checkpoint = write?.kind === "checkpoint" ? write : undefined;
      const pointer = this.sessionPointer(job.issue, role);
      if (write && write.kind !== "checkpoint") {
        const prior = write.prior;
        if (
          pointer?.session !== prior?.session || pointer?.ref !== prior?.ref ||
          pointer?.attempt !== prior?.attempt ||
          (write.kind === "load" &&
            (prior?.session !== session || singleUse)) ||
          (write.kind === "new" && pointer?.session === session)
        ) throw Error("Session changed");
      }
      // Publication follows a commit to the independent checkpoint DB.
      // Recheck the exact session and revisions inside the queue write lock.
      if (
        checkpoint && (
          singleUse || this.mode() !== "running" || j.hold ||
          this.github.restricted(job.issue) ||
          this.modeRevision() !== checkpoint.modeRevision ||
          this.revision(job.issue) !== checkpoint.revision ||
          !this.db.prepare(
            "SELECT 1 FROM sessions WHERE issue=? AND attempt=? AND role=? AND session=? AND ref=?",
          ).get(job.issue, job.attempt, role, session, checkpoint.prior)
        )
      ) throw Error("Checkpoint publication changed");
      // Mark before the prompt. A missing role receipt or a process crash
      // must never allow a later investigator to reload a restricted session.
      if (
        !this.allowedSession(job.issue, role, session) ||
        (pointer?.session !== session &&
          this.db.prepare(
            "SELECT 1 FROM role_observations WHERE session=? LIMIT 1",
          ).get(session))
      ) {
        throw Error("Session cannot be reused");
      }
      if (singleUse) {
        if (
          this.db.prepare("SELECT 1 FROM sessions WHERE session=?").get(session)
        ) throw Error("Fresh session required");
        this.db.prepare("INSERT INTO single_use_sessions VALUES(?)").run(
          session,
        );
      }
      this.db.prepare(
        "INSERT INTO sessions VALUES(?,?,?,?,?) ON CONFLICT(issue,role) DO UPDATE SET session=excluded.session,ref=excluded.ref,attempt=excluded.attempt",
      ).run(job.issue, role, session, ref, job.attempt);
      if (
        checkpoint && role === "implement" && this.db.prepare(
          "SELECT 1 FROM managed_claims WHERE generation=? AND outcome IS NULL",
        ).get(job.issue + "/" + job.attempt)
      ) {
        this.db.prepare(
          "INSERT INTO published_changes(issue,attempt,ref,session) VALUES(?,?,?,?)",
        )
          .run(job.issue, job.attempt, ref, session);
      }
      this.log(job.issue, "session", JSON.stringify({ role, ref }));
    });
  }
  private dashboardCommand(actor: string, id: string) {
    return this.db.prepare(
      "SELECT action,intent,reason FROM dashboard_commands WHERE actor=? AND id=?",
    ).get(actor, id);
  }
  // Project only the authenticated actor's outcome. Neither the target nor
  // the command parameters belong in a receipt or the shared audit feed.
  commandResult(actor: string, id: string, intent?: string) {
    const row = this.dashboardCommand(actor, id);
    if (!row || (intent !== undefined && intent !== row.intent)) return null;
    return {
      id,
      action: String(row.action),
      allowed: row.reason === "applied",
      reason: String(row.reason),
    };
  }
  commandDenial(actor: string, id: string) {
    // Keep the existing receipt contract. Supply detail only when the two
    // records written together still agree, including after row ID reuse.
    const row = this.db.prepare(`SELECT a.reason FROM dashboard_commands d
      JOIN audit a ON a.id=d.audit_id AND a.action=d.action AND a.actor=d.actor
      WHERE d.actor=? AND d.id=? AND d.reason='conflict' AND a.allowed=0 AND d.denial=a.reason`)
      .get(actor, id);
    const reason = auditReason(row?.reason);
    return reason === "applied" || reason === "forbidden" ? undefined : reason;
  }
  discordDecision(receipt: CommandReceipt) {
    return readDecision(this.db, receipt);
  }
  // Capture the decision and both values in the same write transaction as the
  // command. Host calls happen after commit, outside the SQLite write lock.
  auditedCommand(
    actor: string,
    action: string,
    issue: number | undefined,
    apply: (reject: Reject) => boolean,
    request?: { id: string; intent: string; forbidden: boolean },
    discordReceipt?: CommandReceipt,
  ) {
    if (request && discordReceipt) throw Error("Ambiguous command source");
    if (this.inCommand) throw Error("Nested command");
    const state = () => {
      if (issue === undefined) return JSON.stringify(this.mode());
      const job = this.get(issue);
      return JSON.stringify({
        issue,
        stage: job?.stage,
        priority: job?.manual ?? job?.priority,
      });
    };
    return this.tx(() => {
      if (request) {
        const prior = this.dashboardCommand(actor, request.id);
        if (prior) {
          return !request.forbidden && prior.action === action &&
            prior.intent === request.intent && prior.reason === "applied";
        }
      }
      const before = state();
      this.inCommand = true;
      try {
        let denial: Denial = "conflict";
        const reject: Reject = (reason) => {
          denial = reason;
          return false;
        };
        const ok = request?.forbidden ? reject("forbidden") : apply(reject);
        if (typeof ok !== "boolean") {
          throw Error("Expected synchronous command");
        }
        const audit = this.audit(
          actor,
          action,
          before,
          state(),
          ok,
          ok ? "applied" : denial,
        );
        if (discordReceipt) saveDecision(this.db, discordReceipt, audit, ok);
        if (request) {
          const reason = ok
            ? "applied"
            : request.forbidden
            ? "forbidden"
            : "conflict";
          const recorded = this.db.prepare(
            "INSERT INTO dashboard_commands(actor,id,action,intent,reason,audit_id,denial) VALUES(?,?,?,?,?,?,?)",
          ).run(
            actor,
            request.id,
            action,
            request.intent,
            reason,
            audit,
            ok ? null : denial,
          );
          if (recorded.changes !== 1) {
            throw Error("Missing dashboard command result");
          }
        }
        return ok;
      } finally {
        this.inCommand = false;
      }
    });
  }
  audit(
    actor: string,
    action: string,
    before: string,
    after: string,
    allowed: boolean,
    reason: Denial | "applied" | null = null,
  ) {
    const row = this.db.prepare(
      "INSERT INTO audit(actor,action,before,after,allowed,reason) VALUES(?,?,?,?,?,?)",
    ).run(actor, action, before, after, Number(allowed), reason);
    if (row.changes !== 1) throw Error("Missing audit record");
    return row.lastInsertRowid;
  }
  audits(limit?: number, before?: number) {
    if (limit !== undefined) {
      return this.db.prepare(
        "SELECT id,actor,action,allowed,reason,ts,before,after FROM audit WHERE id<? ORDER BY id DESC LIMIT ?",
      ).all(before ?? Number.MAX_SAFE_INTEGER, limit).reverse();
    }
    return this.db.prepare("SELECT * FROM audit ORDER BY id").all();
  }
  revision(issue: number) {
    return Number(
      this.db.prepare("SELECT max(id) AS revision FROM history WHERE issue=?")
        .get(issue)?.revision ?? 0,
    );
  }
  // Only trusted evidence tied to the reviewed state can close without a new PR.
  resolve(
    issue: number,
    revision: number,
    evidence: Resolution,
    locale: Locale,
  ) {
    const message = resolutionNotice(issue, evidence, locale);
    if (!message) return false;
    return this.tx(() => {
      const job = this.get(issue);
      if (
        !job || job.hold || !["queued", "reporter"].includes(job.stage) ||
        this.db.prepare(
          `SELECT 1 FROM operations WHERE issue=? AND target='github'
          AND event='reopened' AND receipt IS NULL AND withdrawn=0`,
        ).get(issue) ||
        job.sha || this.mode() !== "running" || !revision ||
        revision !== this.revision(issue)
      ) return false;
      this.outbox.withdrawGitHub(issue);
      this.db.prepare(
        "UPDATE jobs SET stage='closed',reason=?,expected=NULL WHERE issue=?",
      )
        .run(evidence.kind, issue);
      this.log(
        issue,
        "closed",
        JSON.stringify({ kind: evidence.kind, revision, message }),
      );
      return true;
    });
  }
  private expiredChoice(issue: number) {
    const pending = this.roles.latestQuestion(issue);
    return pending && !pending.decision ? pending.reason : null;
  }
  private suspendChoice(issue: number) {
    const job = this.get(issue);
    if (!job || job.hold || !["qa", "review"].includes(job.stage)) return false;
    const reason = this.expiredChoice(issue);
    if (!reason) return false;
    this.outbox.withdrawWork(issue);
    this.outbox.withdrawReview(issue);
    this.db.prepare(
      "UPDATE jobs SET stage='blocked',hold='spec',expected=NULL,reason=? WHERE issue=?",
    ).run(reason, issue);
    this.log(
      issue,
      "blocked",
      JSON.stringify({ stage: "blocked", hold: "spec", reason }),
    );
    return true;
  }
  // The original dependency can change in another case without an event
  // on this issue. Recheck even when no PR has been published yet.
  suspendExpiredChoice(issue: number, modeRevision: number) {
    if (!this.expiredChoice(issue)) return false;
    return this.tx(() =>
      this.mode() !== "emergency" && this.modeRevision() === modeRevision &&
      !this.github.restricted(issue) && this.suspendChoice(issue)
    );
  }
  reviewProof(issue: number) {
    const job = this.get(issue);
    if (
      job?.stage !== "review" || !job.sha || !job.expected || job.hold ||
      this.expiredChoice(issue)
    ) {
      return;
    }
    const row = this.db.prepare(
      "SELECT detail FROM history WHERE issue=? AND event='result' ORDER BY id DESC LIMIT 1",
    ).get(issue);
    if (!row) return;
    const result = JSON.parse(String(row.detail));
    const proof = result.evidence?.provenance;
    if (
      result.stage !== "review" || result.run !== job.expected ||
      result.sha !== job.sha ||
      !proof || !Number.isSafeInteger(proof.pr) || proof.pr <= 0 ||
      !proof.verification || !proof.review
    ) return;
    return {
      sha: job.sha,
      run: job.expected,
      pr: proof.pr as number,
      originDigest: result.originDigest as string | undefined,
      originsChanged: result.originDigest !== undefined &&
        result.originDigest !== resultOriginDigest(this.db, result.evidence),
      provenance: proof as Record<string, unknown>,
    };
  }
  finish(
    issue: number,
    mergedSha: string,
    locale: Locale = "en",
    confirmation?: {
      revision: number;
      modeRevision: number;
      pr: number;
      run: string;
      commit: string;
      parents: [string, string];
      mergedAt: string;
      authority: string;
      authorityDigest?: string;
    },
    window?: FormalWindow,
  ) {
    const message = mergedNotice(locale);
    if (!message) return false;
    return this.tx(() => {
      if (this.mode() !== "running" || this.github.restricted(issue)) {
        return false;
      }
      const proof = this.reviewProof(issue);
      // Only the legacy synthetic review path accepts a bare SHA.
      const pr = managedPublication(this.db, issue, mergedSha);
      if (pr !== undefined && (!pr || confirmation?.pr !== pr)) return false;
      if (this.suspendChoice(issue)) return false;
      if (
        confirmation
          ? (!proof || proof.originsChanged || confirmation.pr !== proof.pr ||
            confirmation.run !== proof.run ||
            this.workflowAdvanced(issue, proof.run, proof.sha, proof.pr) ||
            confirmation.parents[0] !== proof.provenance.base ||
            confirmation.parents[1] !== proof.sha ||
            this.revision(issue) !== confirmation.revision ||
            this.modeRevision() !== confirmation.modeRevision)
          : !!proof
      ) return false;
      if (window && formalExpired(window)) return false;
      if (
        !this.db.prepare(
          "UPDATE jobs SET stage='closed',reason='merged and verified' WHERE issue=? AND stage='review' AND sha=?",
        ).run(issue, mergedSha).changes
      ) return false;
      this.outbox.withdrawWork(issue);
      this.log(
        issue,
        "closed",
        JSON.stringify({
          kind: "merged",
          sha: mergedSha,
          message,
          confirmation,
        }),
      );
      return true;
    });
  }
  closedTarget(issue: number) {
    if (this.mode() !== "running") return;
    const row = this.db.prepare(
      `SELECT j.hold,g.updatedAt,g.revision,coalesce(c.closed_at,g.updatedAt) AS closedAt FROM jobs j
       JOIN github_intake g USING(issue) LEFT JOIN github_followup_closures c ON c.issue=g.issue AND c.intake=g.revision WHERE g.issue=? AND j.stage='closed'
       AND g.tracked=1 AND g.pending=0 AND g.assigned=0 AND g.state='closed'`,
    ).get(issue);
    if (
      !row || !timestamp(row.updatedAt) || !timestamp(row.closedAt) ||
      row.closedAt > row.updatedAt
    ) return;
    const owned = this.github.stateWrites.ownedClose(issue);
    if (row.hold === "human-closed") {
      if (owned || this.proposed(issue)) return;
    } else if (row.hold !== null || !owned) return;
    return {
      issue,
      revision: this.revision(issue),
      modeRevision: this.modeRevision(),
      intake: Number(row.revision),
      updatedAt: row.updatedAt,
      closedAt: row.closedAt,
      ownedEvent: owned?.event ?? null,
      followupRevision: this.github.followups.revision(
        issue,
        Number(row.revision),
      ),
    };
  }
  dismissFollowup(target: ClosedTarget, record: number, comment: number) {
    return this.tx(() => {
      const current = this.closedTarget(target.issue);
      const candidate = this.github.followups.get(comment);
      if (
        !current || !sameClosedTarget(current, target) ||
        candidate?.issue !== target.issue ||
        !Number.isSafeInteger(record) || record < 1
      ) return false;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(
          target.issue,
          "reassessment/" + record,
        ).changes
      ) return false;
      if (
        !this.db.prepare(
          "UPDATE github_followups SET eligible=0,version=version+1 WHERE comment=? AND version=? AND eligible=1 AND deleted=0",
        ).run(comment, candidate.version).changes
      ) throw Error("Stale followup");
      this.audit(
        "github/review",
        "followup-unrelated",
        JSON.stringify({ issue: target.issue, revision: target.revision }),
        JSON.stringify({ record }),
        true,
      );
      return true;
    });
  }
  applyReassessment(
    target: ClosedTarget,
    record: number,
    reason: string,
    reviewedAt: string,
  ) {
    if (
      !Number.isSafeInteger(record) || record < 1 || !timestamp(reviewedAt) ||
      reviewedAt < target.updatedAt ||
      !["recurrence", "additional-info", "misclassification", "regression"]
        .includes(reason)
    ) return false;
    return this.continueJob(
      target.issue,
      "reassessment/" + record,
      reason,
      "closed",
      undefined,
      { target, reviewedAt },
    );
  }
  reopen(issue: number, id: string, reason: string) {
    return this.resume(issue, id, reason, "closed");
  }
  private proposed(issue: number) {
    return this.db.prepare(
      `SELECT (${lastProposal}) AS event FROM jobs j WHERE j.issue=?`,
    ).get(issue)?.event === "reopen-proposed";
  }
  // Never delegate this command to reopen(), even if ownership changes.
  proposeReopen(issue: number, revision: number, reason: string) {
    return this.tx(() => {
      const j = this.get(issue);
      if (
        j?.stage !== "closed" || j.hold !== "human-closed" ||
        this.mode() === "emergency" || this.github.get(issue) ||
        this.revision(issue) !== revision || this.proposed(issue) ||
        !["recurrence", "additional-info", "misclassification"].includes(reason)
      ) return false;
      this.log(
        issue,
        "reopen-proposed",
        JSON.stringify({
          changeId: "dashboard/proposal/" + revision,
          reason,
        }),
      );
      return true;
    });
  }
  // Only trusted, ordered observations of a human action. Never echo the change to GitHub.
  observeHumanState(issue: number, state: "open" | "closed", revision: number) {
    return this.tx(() => {
      if (this.github.restricted(issue)) return false;
      const j = this.get(issue);
      if (!j || j.hold === "security" || j.hold === "assigned") return false;
      if (
        !this.db.prepare(
          `INSERT INTO human_state VALUES (?,?,?) ON CONFLICT(issue) DO UPDATE SET
          revision=excluded.revision,state=excluded.state WHERE excluded.revision>revision`,
        ).run(issue, revision, state).changes
      ) return false;
      if (state === "open") {
        if (j.stage === "closed") this.humanReopen(issue);
        // A pending shutdown must finish before the new attempt can start.
        return true;
      }
      this.outbox.withdrawGitHub(issue);
      if (j.hold === "human-closed") return true;
      if (j.stage === "working") {
        const plan = this.stopPlan(j);
        if (plan?.next.stage === "blocked") {
          GitHubIntake.rememberWait(this.db, {
            issue,
            stage: "blocked",
            hold: plan.next.hold ?? null,
            reason: plan.next.reason,
            expected: null,
          });
        }
        const ref = plan?.ref ?? j.checkpoint ?? issue + "/" + j.attempt;
        const next = {
          stage: "blocked",
          hold: "interrupted",
          reason: "human-closed",
        };
        this.db.prepare("UPDATE jobs SET hold='human-closed' WHERE issue=?")
          .run(issue);
        this.db.prepare("INSERT OR REPLACE INTO stops VALUES(?,?,?)")
          .run(issue, j.attempt, JSON.stringify({ ref, next }));
        this.recordHistory(issue, "closing", JSON.stringify({ revision }));
      } else this.humanClose(issue, j.checkpoint);
      return true;
    });
  }
  private humanClose(issue: number, checkpoint: string | null) {
    const current = this.get(issue);
    if (current?.stage === "blocked") {
      GitHubIntake.rememberWait(this.db, current);
    }
    this.db.prepare(
      "UPDATE jobs SET stage='closed',hold='human-closed',reason='closed by human',expected=NULL,checkpoint=? WHERE issue=?",
    ).run(checkpoint, issue);
    this.log(issue, "human-closed");
    if (
      this.db.prepare("SELECT state FROM human_state WHERE issue=?").get(issue)
        ?.state === "open"
    ) {
      this.humanReopen(issue);
    }
  }
  private humanReopen(issue: number) {
    this.outbox.withdrawGitHub(issue);
    this.db.prepare(
      "UPDATE operations SET withdrawn=1 WHERE issue=? AND target='discord' AND event='reopen-proposed' AND receipt IS NULL",
    ).run(issue);
    if (!GitHubIntake.restoreWait(this.db, issue, "blocked")) {
      this.db.prepare("DELETE FROM failure_signals WHERE issue=?").run(issue);
      this.db.prepare(
        "UPDATE jobs SET stage='queued',reason=NULL,hold=NULL,failures=0,expected=NULL WHERE issue=?",
      ).run(issue);
    }
    this.log(issue, "human-reopened");
  }
  answer(issue: number, id: string) {
    return this.resume(issue, id, "reporter response", "reporter");
  }
  private recordFailure(issue: number, reason: string, condition?: string) {
    const repeated = condition &&
      !this.db.prepare("INSERT OR IGNORE INTO failure_signals VALUES(?,?)").run(
        issue,
        condition,
      ).changes;
    const cap = repeated ? 1 : this.limit;
    this.db.prepare(`UPDATE jobs SET failures=failures+1,reason=?,expected=NULL,
      stage=CASE WHEN failures+1>=? THEN 'blocked' ELSE 'queued' END,
      hold=CASE WHEN failures+1>=? THEN 'limit' ELSE NULL END WHERE issue=?`)
      .run(reason, cap, cap, issue);
    if (repeated) {
      this.db.prepare("UPDATE jobs SET hold='unchanged' WHERE issue=?").run(
        issue,
      );
    }
    this.log(issue, "failure", reason);
    return this.get(issue)!.stage;
  }
  list() {
    return this.db.prepare("SELECT * FROM jobs ORDER BY seq")
      .all() as unknown as Job[];
  }
  visibleJobs() {
    return this.db.prepare(
      `SELECT jobs.* FROM jobs LEFT JOIN github_intake USING(issue)
      WHERE jobs.hold IS NOT 'security' AND github_intake.pending IS NOT 1 ORDER BY jobs.seq`,
    )
      .all() as unknown as Job[];
  }
  pendingGitHubTransition(issue: number) {
    return this.db.prepare(`SELECT CASE
      WHEN ${pendingTransition("closed")} THEN 'closed'
      WHEN ${pendingTransition("reopened")} THEN 'reopened'
      END AS event FROM jobs j WHERE j.issue=?`).get(issue)?.event;
  }
  private reviewWait(issue: number) {
    const proof = this.reviewProof(issue);
    if (!proof) return;
    if (proof.originsChanged) return "checks" as const;
    return this.workflowWait(issue, proof.run, proof.sha, proof.pr);
  }
  dashboardJobs(showProposals = false) {
    // Batch revisions and roles. Only return roles for the current attempt,
    // preserving their original registration order without loading session IDs.
    const rows = this.db.prepare(
      `WITH revisions AS (SELECT issue,max(id) AS revision FROM history GROUP BY issue),
       followups AS (${readyFollowups}),
       early AS (SELECT issue,sum(awaiting) AS awaiting,count(*)-sum(awaiting) AS unmatched
         FROM (${visibleEarlyFollowups}) WHERE ? GROUP BY issue)
       SELECT j.issue,coalesce(r.revision,0) AS revision,j.stage,j.reason,w.reason AS observation,
         early.awaiting,early.unmatched,rw.step AS retirementWait,
         EXISTS(SELECT 1 FROM interrupted_quota iq WHERE iq.issue=j.issue AND iq.attempt=j.attempt) AS quotaPending,
         EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=j.issue) AS closurePending,
         CASE WHEN ? AND j.stage='closed' THEN EXISTS(SELECT 1 FROM followups f WHERE f.issue=j.issue) END AS followup,
         CASE WHEN j.stage='working' AND json_valid(stop.plan) THEN
           CASE WHEN json_extract(stop.plan,'$.next.stage')='blocked'
             THEN json_extract(stop.plan,'$.next.reason') END END AS stop_reason,
         CASE WHEN ? AND j.stage='closed' AND j.hold='human-closed'
           THEN (${lastProposal}) IS 'reopen-proposed' END AS proposed,
         CASE WHEN retry.retry_at>? THEN retry.retry_at END AS retryAt,
         ${pendingTransition("reopened")} AS reopening,
         ${pendingTransition("closed")} AS closing,
         (j.stage='working' AND stop.issue IS NOT NULL) AS stopping,
         coalesce(j.manual,j.priority) AS priority,j.attempt,j.failures,j.hold,j.backlog,
         json_group_array(s.role ORDER BY s.rowid) FILTER (WHERE s.role IS NOT NULL) AS roles
       FROM jobs j LEFT JOIN github_intake i ON i.issue=j.issue
         LEFT JOIN revisions r ON r.issue=j.issue
         LEFT JOIN early ON early.issue=j.issue
         LEFT JOIN formal_waits w ON w.issue=j.issue AND w.revision=r.revision
         LEFT JOIN github_rechecks retry ON retry.issue=j.issue AND j.stage='queued'
            AND retry.github_revision=coalesce(i.revision,0)
         LEFT JOIN stops stop ON stop.issue=j.issue AND stop.attempt=j.attempt
         LEFT JOIN retirement_wait rw ON rw.issue=stop.issue AND rw.attempt=stop.attempt
         LEFT JOIN sessions s ON s.issue=j.issue AND s.attempt=j.attempt
       WHERE j.hold IS NOT 'security' AND i.pending IS NOT 1
         GROUP BY j.seq ORDER BY
           CASE j.stage WHEN 'working' THEN 0 WHEN 'queued' THEN 1 WHEN 'closed' THEN 3 ELSE 2 END,
           closurePending,reopening,retryAt IS NOT NULL,coalesce(retry.yielded,0),
           CASE WHEN retry.yielded=1 THEN retry.retry_at END,
           CASE WHEN j.stage='queued' AND j.manual IS NULL THEN j.backlog ELSE 0 END,
           CASE WHEN j.stage='queued' THEN coalesce(j.manual,j.priority) END, j.seq`,
    ).all(
      Number(showProposals),
      Number(showProposals),
      Number(showProposals),
      Date.now(),
    );
    return rows.map((row) => ({
      issue: Number(row.issue),
      workspaceStop: workspaceStop(
        row.stage === "blocked" ? row.reason : row.stop_reason,
      ),
      qaWait:
        (row.stage === "review"
          ? this.reviewWait(Number(row.issue))
          : undefined) ?? qaWait(row.observation, row.reason, row.stage),
      workspaceReview: showProposals && row.stage === "blocked" &&
          workspaceRecovery(row.reason, row.hold)
        ? this.workspaceReview(Number(row.issue))
        : undefined,
      emergencyReview: showProposals && row.stage === "blocked" &&
          row.hold === "interrupted" && row.reason === "emergency" &&
          !row.quotaPending
        ? true
        : undefined,
      quotaPending: row.quotaPending === 1 ? true : undefined,
      closurePending: row.closurePending === 1,
      earlyFollowups: row.awaiting === null ? undefined : {
        awaitingClosure: Number(row.awaiting),
        unmatched: Number(row.unmatched),
      },
      followupPending: row.followup === 1 ? true : undefined,
      proposed: row.proposed === null ? undefined : Boolean(row.proposed),
      revision: Number(row.revision),
      retryAt: row.retryAt === null ? null : Number(row.retryAt),
      reopening: Boolean(row.reopening),
      closing: Boolean(row.closing),
      stage: row.stage as Stage,
      stopping: Boolean(row.stopping),
      retirementWait: row.stopping && typeof row.retirementWait === "string" &&
          Object.hasOwn(retirementWaitLabels, row.retirementWait)
        ? row.retirementWait as RetirementWait
        : undefined,
      priority: Number(row.priority),
      attempt: Number(row.attempt),
      failures: Number(row.failures),
      hold: row.hold as string | null,
      backlog: Number(row.backlog),
      roles: JSON.parse(String(row.roles)) as string[],
    }));
  }
  // Project identifiers from the latest matching receipt or formal result.
  // A queued publication, a scheduled run or a bare working SHA is insufficient.
  formalCandidates(after: number, limit: number) {
    return this.db.prepare(`SELECT j.issue,j.attempt,j.sha FROM jobs j
      LEFT JOIN github_intake g USING(issue)
      WHERE j.stage IN ('qa','review') AND j.hold IS NULL AND j.sha IS NOT NULL
        AND g.pending IS NOT 1 AND g.assigned IS NOT 1 AND g.state IS NOT 'closed'
        AND j.issue>? ORDER BY j.issue LIMIT ?`).all(after, limit);
  }
  dashboardPublications(issue?: number) {
    const read = () => this.publicationRows(issue);
    return this.db.isTransaction ? read() : this.readView(read);
  }
  private publicationRows(issue?: number) {
    const rows = this.db.prepare(`
      WITH visible AS (
        SELECT j.issue,j.sha,j.expected FROM jobs j
        LEFT JOIN github_intake i ON i.issue=j.issue
        WHERE j.stage IN ('qa','review','closed') AND j.hold IS NULL
          AND i.pending IS NOT 1 AND j.sha IS NOT NULL
          ${issue === undefined ? "" : "AND j.issue=?"}
      ), published AS (
        SELECT o.issue,max(o.id) id FROM operations o JOIN visible USING(issue)
        WHERE o.target='github' AND o.event='qa' GROUP BY o.issue
      ), latest AS (
        SELECT h.issue,max(h.id) id FROM history h JOIN visible USING(issue)
        WHERE h.event='result' GROUP BY h.issue
      )
      SELECT v.issue,v.sha,o.receipt IS NOT NULL AS acknowledged,
        CASE WHEN o.withdrawn=0 AND o.error IS NULL
          AND typeof(o.tries)='integer' AND o.tries BETWEEN 1 AND 9007199254740991
          AND typeof(o.generation)='integer' AND o.generation BETWEEN 0 AND 9007199254740991
          AND json_valid(o.receipt) AND json_valid(o.payload) THEN
          CASE WHEN json_extract(o.receipt,'$.repo')=?
            AND json_type(o.receipt,'$.issue')='integer'
            AND json_type(o.receipt,'$.id')='integer'
            AND json_extract(o.receipt,'$.issue')=v.issue
            AND json_extract(o.receipt,'$.id')=o.id
            AND json_extract(o.receipt,'$.head')='steward/'||v.issue
            AND json_extract(o.receipt,'$.sha')=v.sha
            AND json_extract(o.payload,'$.job.sha')=v.sha
            AND json_type(o.receipt,'$.number')='integer'
            AND json_extract(o.receipt,'$.number') BETWEEN 1 AND 9007199254740991
            AND json_type(o.receipt,'$.digest')='text'
            AND length(json_extract(o.receipt,'$.digest'))=64
            AND json_extract(o.receipt,'$.digest') NOT GLOB '*[^a-f0-9]*'
          THEN json_extract(o.receipt,'$.number') END
        END AS publication,
        CASE WHEN json_valid(h.detail) AND json_valid(p.plan) THEN
          CASE WHEN json_extract(h.detail,'$.mode')='enforce'
            AND json_extract(h.detail,'$.sha')=v.sha
            AND json_extract(h.detail,'$.run')=v.expected
            AND json_extract(h.detail,'$.evidence.plan')=p.plan
            AND json_type(h.detail,'$.evidence.provenance.pr')='integer'
          THEN json_object('pr',json_extract(h.detail,'$.evidence.provenance.pr'),
            'context',json_extract(h.detail,'$.evidence.provenance.context'),
            'run',v.expected,'sha',json_extract(p.plan,'$.sha'),
            'enabled',json_extract(p.plan,'$.enabled'),
            'id',json_extract(p.plan,'$.runId'),'attempt',json_extract(p.plan,'$.attempt'))
          END
        END AS formal
      FROM visible v
      LEFT JOIN published pub ON pub.issue=v.issue
      LEFT JOIN operations o ON o.id=pub.id
      LEFT JOIN latest ON latest.issue=v.issue
      LEFT JOIN history h ON h.id=latest.id
      LEFT JOIN plans p ON p.issue=v.issue AND p.run=v.expected
    `).all(...(issue === undefined ? [] : [issue]), REPO);
    for (const row of rows) {
      const pr = managedPublication(
        this.db,
        Number(row.issue),
        String(row.sha),
      );
      // A formal result can identify a PR independently, but cannot repair
      // a contradictory delivery receipt.
      const invalidReceipt = row.acknowledged && row.publication === null;
      const conflict = row.publication !== null &&
        typeof row.formal === "string" &&
        JSON.parse(row.formal).pr !== row.publication;
      delete row.acknowledged;
      if (
        invalidReceipt || conflict ||
        (pr !== undefined && (!pr || pr !== row.publication))
      ) {
        row.publication = null;
        row.formal = null;
      }
    }
    return rows;
  }
  dashboardEvents() {
    // Only these two detail fields participate in the metrics. Keep raw case
    // records, evidence and private notes out of the dashboard read path.
    return this.db.prepare(
      `SELECT h.id,h.issue,h.ts,h.event,
         CASE WHEN h.event IN ('opened','backlog') THEN
           CASE WHEN h.detail='' THEN ''
             WHEN json_valid(h.detail) THEN json_object('received',json_extract(h.detail,'$.received')) END
         WHEN h.event='result' AND json_valid(h.detail) THEN
           CASE WHEN json_extract(h.detail,'$.stage')='review' THEN '{"stage":"review"}' END
         END AS detail
       FROM history h JOIN jobs j ON j.issue=h.issue
       LEFT JOIN github_intake i ON i.issue=j.issue
       WHERE j.hold IS NOT 'security' AND i.pending IS NOT 1 ORDER BY h.id`,
    ).iterate() as Iterable<{
      id: number;
      issue: number;
      ts: string;
      event: string;
      detail: string | null;
    }>;
  }
  occupied() {
    return !!this.db.prepare("SELECT 1 FROM jobs WHERE stage='working'").get();
  }
  // Use one SQLite snapshot for grants-filtered rows, history and command versions.
  readView<T>(read: () => T) {
    this.db.exec("BEGIN");
    try {
      return read();
    } finally {
      this.db.exec("ROLLBACK");
    }
  }
  history() {
    return this.db.prepare("SELECT * FROM history ORDER BY id").all();
  }
  workingJob() {
    return this.db.prepare("SELECT * FROM jobs WHERE stage='working'")
      .get() as unknown as Job | undefined;
  }
  get(issue: number) {
    return this.db.prepare("SELECT * FROM jobs WHERE issue=?").get(
      issue,
    ) as unknown as Job | undefined;
  }
  // Unclassified deliveries never enter the worker or outbox.
  intake(issue: number, delivery: string, assigned: boolean) {
    if (!Number.isSafeInteger(issue) || issue <= 0 || !delivery.trim()) {
      return false;
    }
    return this.tx(() => {
      if (
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          delivery,
          issue,
        ).changes || this.get(issue) || this.github.restricted(issue)
      ) return false;
      return !!this.db.prepare(
        "INSERT OR IGNORE INTO inbox(issue,assigned) VALUES(?,?)",
      ).run(issue, Number(assigned)).changes;
    });
  }
  awaitingClassification() {
    return this.db.prepare(
      "SELECT issue,assigned,received FROM inbox ORDER BY received,issue",
    ).all();
  }
  classify(issue: number, decision: "normal" | "security" | "assigned") {
    if (!["normal", "security", "assigned"].includes(decision)) {
      throw Error("Invalid classification");
    }
    return this.tx(() => {
      if (this.github.get(issue)) return false;
      const row = this.db.prepare(
        "DELETE FROM inbox WHERE issue=? RETURNING assigned,received",
      ).get(issue);
      if (!row || this.get(issue)) return false;
      const hold = decision === "security"
        ? "security"
        : row.assigned || decision === "assigned"
        ? "assigned"
        : null;
      this.db.prepare(
        "INSERT INTO jobs(issue,stage,backlog,hold,reason) VALUES(?,?,0,?,?)",
      ).run(issue, hold ? "blocked" : "queued", hold, hold);
      this.log(issue, "opened", JSON.stringify({ received: row.received }));
      return true;
    });
  }
  receive(
    payload: unknown,
    backlog = false,
    delivery?: string,
    hold: "security" | "assigned" | null = null,
  ) {
    const n = parseIssue(payload);
    if (!n) return false;
    return this.tx(() => {
      if (
        delivery !== undefined &&
        (!delivery.trim() ||
          !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
            delivery,
            n,
          ).changes)
      ) return false;
      if (backlog && this.github.adoptBacklog(n, hold)) return true;
      if (
        this.github.restricted(n) ||
        this.db.prepare("SELECT 1 FROM inbox WHERE issue=?").get(n)
      ) {
        return false;
      }
      const ok = this.db.prepare(
        "INSERT INTO jobs(issue,stage,backlog,hold,reason) VALUES(?,?,?,?,?) ON CONFLICT(issue) DO NOTHING",
      ).run(n, hold ? "blocked" : "queued", Number(backlog), hold, hold)
        .changes;
      if (ok) this.log(n, backlog ? "backlog" : "opened");
      return Boolean(ok);
    });
  }
  rank(
    issue: number,
    priority: number,
    reason: string,
    source: "human" | "agent",
    {
      messageId,
      expectedRevision,
      expectedMode,
      observedRevision,
      reject = () => false,
    }: {
      messageId?: string;
      expectedMode?: number;
      expectedRevision?: number;
      observedRevision?: number;
      reject?: Reject;
    } = {},
  ) {
    if (
      !Number.isInteger(priority) || priority < 0 || priority > 4 ||
      !reason.trim()
    ) throw Error("Invalid ranking");
    return this.tx(() => {
      const j = this.get(issue);
      if (!j || j.hold === "security" || this.github.get(issue)) return false;
      if (
        observedRevision !== undefined &&
        this.revision(issue) !== observedRevision
      ) return reject("stale");
      if (
        (expectedMode !== undefined && this.modeRevision() !== expectedMode) ||
        (source === "agent" && j.manual !== null) ||
        (expectedRevision !== undefined &&
          (this.revision(issue) !== expectedRevision || j.stage !== "queued" ||
            j.hold || this.mode() !== "running"))
      ) return false;
      if (!this.firstMessage(messageId)) return reject("duplicate");
      this.changePriority(issue, priority, reason, source);
      return true;
    });
  }
  private changePriority(
    issue: number,
    priority: number,
    reason: string,
    source: "human" | "agent",
  ) {
    const field = source === "human" ? "manual" : "priority";
    const changed = this.db.prepare(
      "UPDATE jobs SET " + field + "=? WHERE issue=?",
    ).run(priority, issue);
    if (changed.changes !== 1) throw Error("Priority update incomplete");
    this.log(issue, "priority", JSON.stringify({ priority, reason, source }));
  }
  // An edit freezes publication and completion. Trusted invalidations must still
  // update the suspended state that GitHubIntake will restore on confirmation.
  private reviewState(issue: number) {
    const job = this.get(issue);
    if (!job) return;
    if (
      job.hold === "github-check" && job.stage === "blocked" &&
      this.github.get(issue)
    ) {
      const saved = this.db.prepare(
        "SELECT stage,expected FROM github_waits WHERE issue=? AND stage IN ('qa','review')",
      ).get(issue);
      if (saved) return { job, suspended: true, expected: saved.expected };
    }
    if (!job.hold && (job.stage === "qa" || job.stage === "review")) {
      return { job, suspended: false, expected: job.expected };
    }
  }
  private reviseQA(
    issue: number,
    suspended: boolean,
    sha: string,
    run: string | null,
    event: "expect" | "head" | "check-rerun",
    detail: string,
    reason: string | null = null,
  ) {
    if (event === "head") this.outbox.withdrawWork(issue);
    this.db.prepare("UPDATE jobs SET sha=? WHERE issue=?").run(sha, issue);
    const table = suspended ? "github_waits" : "jobs";
    this.db.prepare(
      `UPDATE ${table} SET expected=?,stage='qa',reason=? WHERE issue=?`,
    ).run(run, reason, issue);
    if (!suspended) return this.log(issue, event, detail);
    this.outbox.withdrawReview(issue);
    this.recordHistory(issue, event, detail);
  }
  private requeueReview(
    issue: number,
    event: "review-change" | "reinvestigate",
    detail: string,
  ) {
    this.outbox.withdrawWork(issue);
    this.db.prepare(
      "UPDATE jobs SET stage='queued',expected=NULL,reason=? WHERE issue=?",
    ).run(event, issue);
    this.log(issue, event, detail);
  }
  // A webhook invalidates an observation, never proves a new head, an
  // approval, a conflict or a merge. Bump history even during QA so an
  // in-flight assessment cannot commit against the previous observation.
  observePullRequest(issue: number, pr: number, delivery: string) {
    return this.tx(() => {
      const job = this.get(issue);
      if (
        !job?.sha || job.hold || !["qa", "review"].includes(job.stage) ||
        this.github.restricted(issue) ||
        this.dashboardPublications(issue)[0]?.publication !== pr ||
        !this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(
          delivery,
          issue,
        ).changes
      ) return false;
      this.db.prepare(
        "UPDATE jobs SET stage='qa',reason='PR changed' WHERE issue=?",
      ).run(issue);
      this.outbox.withdrawReview(issue);
      this.recordHistory(
        issue,
        "pr-observed",
        JSON.stringify({ pr, sha: job.sha, attempt: job.attempt }),
      );
      return true;
    });
  }
  reviewChange(
    issue: number,
    attempt: number,
    sha: string,
    reason: "changes-requested" | "conflict",
    eventId: number,
    guard?: {
      revision: number;
      modeRevision: number;
      pr: number;
      window?: FormalWindow;
    },
  ) {
    return this.tx(() => {
      if (
        guard &&
        (this.mode() !== "running" ||
          this.modeRevision() !== guard.modeRevision ||
          this.revision(issue) !== guard.revision ||
          this.github.restricted(issue) ||
          this.dashboardPublications(issue)[0]?.publication !== guard.pr)
      ) return false;
      const state = this.reviewState(issue);
      if (!state || state.job.sha !== sha || state.job.attempt !== attempt) {
        return false;
      }
      if (guard?.window && formalExpired(guard.window)) return false;
      if (
        !this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(
          issue,
          "github/review/" + eventId,
        ).changes
      ) return false;
      const detail = JSON.stringify({ attempt, sha, reason, eventId });
      if (state.suspended) {
        // No saved review means a normal unassigned issue returns to the queue.
        this.db.prepare("DELETE FROM github_waits WHERE issue=?").run(issue);
        this.outbox.withdrawReview(issue);
        this.outbox.withdrawWork(issue);
        this.recordHistory(issue, "review-change", detail);
      } else this.requeueReview(issue, "review-change", detail);
      return true;
    });
  }
  followUp(
    issue: number,
    revision: number,
    action: "handoff" | "reinvestigate",
    actor: string,
    messageId: string,
  ) {
    return this.tx(() => {
      const job = this.get(issue);
      if (
        !job || job.hold || this.mode() === "emergency" ||
        this.revision(issue) !== revision || this.stopPlan(job) ||
        !actor.trim() || !messageId.trim() || !this.firstMessage(messageId)
      ) return false;
      const detail = JSON.stringify({ actor, revision });
      if (action === "reinvestigate") {
        if (job.stage !== "qa" && job.stage !== "review") return false;
        this.requeueReview(issue, action, detail);
        return true;
      }
      if (
        action !== "handoff" || job.stage === "blocked" ||
        job.stage === "closed"
      ) return false;
      this.outbox.withdrawWork(issue);
      if (job.stage === "working") {
        const ref = job.checkpoint ?? issue + "/" + job.attempt;
        const next = {
          stage: "blocked",
          hold: "handoff",
          reason: "human handoff",
        };
        this.db.prepare("INSERT INTO stops VALUES(?,?,?)").run(
          issue,
          job.attempt,
          JSON.stringify({ ref, next }),
        );
        this.db.prepare("UPDATE jobs SET hold='handoff' WHERE issue=?").run(
          issue,
        );
      } else {
        this.db.prepare(
          "UPDATE jobs SET stage='blocked',hold='handoff',reason='human handoff',expected=NULL WHERE issue=?",
        ).run(issue);
      }
      this.log(issue, action, detail);
      return true;
    });
  }
  // Selection and the comparison at claim time use exactly the same ordering.
  claimCandidate(expected?: ClaimCandidate) {
    const row = this.db.prepare(
      `SELECT jobs.issue,github_intake.updatedAt,coalesce(github_intake.revision,0) AS intakeRevision,
        coalesce(r.generation,0) AS recheck,
        (SELECT revision FROM mode_revision WHERE id=1) AS modeRevision,
        coalesce((SELECT max(id) FROM history WHERE issue=jobs.issue),0) AS revision
      FROM jobs LEFT JOIN github_intake USING(issue)
      LEFT JOIN github_rechecks r ON r.issue=jobs.issue
        AND r.github_revision=coalesce(github_intake.revision,0)
      WHERE jobs.stage='queued' AND jobs.hold IS NULL
      AND (SELECT mode FROM settings WHERE id=1)='running'
      AND github_intake.pending IS NOT 1 AND github_intake.assigned IS NOT 1
      AND github_intake.state IS NOT 'closed'
      AND NOT EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=jobs.issue)
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.issue=jobs.issue AND o.target='github'
        AND o.event='reopened' AND o.receipt IS NULL AND o.withdrawn=0)
      AND (r.retry_at IS NULL OR r.retry_at<=?)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE stage='working')
      ORDER BY coalesce(r.yielded,0),CASE WHEN r.yielded=1 THEN r.retry_at END,
        CASE WHEN manual IS NULL THEN backlog ELSE 0 END,coalesce(manual,priority),seq LIMIT 1`,
    ).get(Date.now()) as ClaimCandidate | undefined;
    if (
      !row || (expected !== undefined &&
        (row.issue !== expected.issue || row.revision !== expected.revision ||
          row.modeRevision !== expected.modeRevision ||
          row.recheck !== expected.recheck ||
          row.intakeRevision !== expected.intakeRevision ||
          row.updatedAt !== expected.updatedAt))
    ) {
      return null;
    }
    return row;
  }
  // Bind the failed read to this GitHub revision. A newer notice must pass
  // intake confirmation, then it can be checked again before the deadline.
  deferIssueRead(expected: ClaimCandidate, status: 404 | 410, retryAt: number) {
    return this.tx(() => {
      if (
        !Number.isSafeInteger(retryAt) || retryAt <= Date.now() ||
        !this.claimCandidate(expected)
      ) return false;
      this.db.prepare(
        `INSERT INTO github_rechecks(issue,github_revision,status,retry_at,generation,yielded)
         VALUES(?,coalesce((SELECT revision FROM github_intake WHERE issue=?),0),?,?,1,1)
         ON CONFLICT(issue) DO UPDATE SET github_revision=excluded.github_revision,
         status=excluded.status,retry_at=excluded.retry_at,
         generation=generation+1,yielded=1`,
      ).run(expected.issue, expected.issue, status, retryAt);
      return true;
    });
  }
  // Use the latest human decision if present, otherwise the opening decision.
  openingProof(issue: number) {
    return this.github.openingProof(issue);
  }
  deferClaim(expected: ClaimCandidate, snapshot: IssueState) {
    return this.tx(() => {
      if (
        snapshot.issue !== expected.issue || !this.claimCandidate(expected) ||
        (expected.updatedAt && snapshot.updatedAt < expected.updatedAt)
      ) return false;
      return this.github.deferStart(snapshot);
    });
  }
  // A generation number is only unique within one workspace manager.
  // Never infer the owner of an already occupied unbound (legacy) slot.
  currentManagedClaim(lineage: string, generation: string) {
    return currentManagedClaim(this.db, lineage, generation);
  }
  managerMatches(lineage: string | undefined, initial = false) {
    const row = this.db.prepare(
      "SELECT lineage FROM workspace_manager_binding WHERE id=1",
    ).get();
    if (row) return row.lineage === lineage;
    if (this.db.prepare("SELECT 1 FROM managed_claims LIMIT 1").get()) {
      return false;
    }
    return lineage === undefined ||
      (initial && typeof lineage === "string" &&
        /^[a-f0-9-]{36}$/.test(lineage) && !this.occupied());
  }
  claim(
    expected?: ClaimCandidate,
    lineage?: string,
    admission?: { signal: AbortSignal; contractGate?: ContractQuota },
  ) {
    return this.tx(() => {
      const row = this.claimCandidate(expected);
      // Expiry permits another check. It never authorizes an unchecked start.
      if (!row || (row.recheck && !expected)) return null;
      if (
        !this.managerMatches(lineage, true) ||
        this.db.prepare("SELECT 1 FROM managed_claims WHERE outcome IS NULL")
          .get()
      ) return null;
      // The writer wait may have consumed the remaining grant. Only the
      // queue-bound ledger can validate it here. Do not call remote readers.
      if (
        admission &&
        (admission.signal.aborted ||
          (admission.contractGate !== undefined &&
            !admission.contractGate.validFor(this.contracts)))
      ) return null;
      if (lineage !== undefined) {
        this.db.prepare(
          "INSERT OR IGNORE INTO workspace_manager_binding VALUES(1,?)",
        ).run(lineage);
      }
      const n = Number(row.issue);
      this.db.prepare("DELETE FROM github_rechecks WHERE issue=?").run(n);
      // Even with a polling interval longer than the delay, let other issues
      // progress. After one successful claim restore ordinary priority for due retries.
      this.db.prepare("UPDATE github_rechecks SET yielded=0 WHERE yielded=1")
        .run();
      this.db.prepare(
        "UPDATE jobs SET stage='working', attempt=attempt+1, reason=NULL WHERE issue=?",
      ).run(n);
      if (lineage !== undefined) {
        this.db.prepare(
          "INSERT INTO managed_claims(generation) SELECT issue||'/'||attempt FROM jobs WHERE issue=?",
        ).run(n);
      }
      this.log(n, "claimed");
      return this.get(n)!;
    });
  }
  note(
    issue: number,
    feature: string,
    status: typeof knowledgeStatuses[number],
    source: string,
    actor: string,
    summary: string,
  ) {
    if (
      !Number.isSafeInteger(issue) || issue <= 0 ||
      !knowledgeStatuses.includes(status) ||
      [feature, source, actor, summary].some((x) =>
        typeof x !== "string" || !x.trim()
      )
    ) return false;
    return this.tx(() => {
      const j = this.get(issue);
      if (!j || j.hold === "security" || this.github.get(issue)) return false;
      const { lastInsertRowid } = this.db.prepare(
        "INSERT INTO knowledge(issue,feature,status,source,actor,summary) VALUES(?,?,?,?,?,?)",
      ).run(issue, feature, status, source, actor, summary);
      const knowledgeId = Number(lastInsertRowid);
      // Knowledge is a separate Confluence entry, not an Issue status update.
      this.recordHistory(
        issue,
        "knowledge",
        JSON.stringify({ knowledgeId, status }),
      );
      this.outbox.reserve(
        issue,
        "knowledge",
        ["confluence"],
        JSON.stringify({
          knowledgeId,
          issue,
          feature,
          status,
          source,
          actor,
          summary,
        }),
      );
      if (
        status === "approved" || status === "conflict" || status === "obsolete"
      ) {
        const affected = this.db.prepare(`SELECT DISTINCT j.issue FROM jobs j
          JOIN role_observations r ON r.issue=j.issue AND r.question IS NOT NULL
          WHERE j.stage IN ('qa','review') AND j.hold IS NULL AND
          (j.issue=? OR EXISTS(SELECT 1 FROM knowledge k
            WHERE k.id=json_extract(r.detail,'$.reuse.note') AND k.feature=?))`)
          .all(issue, feature);
        for (const row of affected) this.suspendChoice(Number(row.issue));
      }
      return true;
    });
  }
  knowledgeSource(serial: number) {
    const source = knowledgeSource(this.db, serial);
    if (!source) return;
    const job = this.get(source.op.issue);
    if (job && job.hold !== "security" && !this.github.get(source.op.issue)) {
      return source;
    }
  }
  priorNoteCount(feature: string, id: number) {
    // Only a definitively unsent withdrawal can leave a gap in page versions.
    // Never omit an uncertain write or a missing reservation from the count.
    return this.db.prepare(
      `SELECT count(*) AS n FROM knowledge k WHERE feature=? AND id<?
       AND NOT EXISTS(SELECT 1 FROM operations o
         WHERE o.target='confluence' AND o.event='knowledge' AND o.issue=k.issue
         AND o.withdrawn=1 AND o.receipt IS NULL AND (o.tries=0 OR o.error='not sent')
         AND json_valid(o.payload) AND json_extract(o.payload,'$.knowledgeId')=k.id
         AND json_extract(o.payload,'$.feature')=k.feature)`,
    ).get(feature, id)?.n;
  }
  knowledge(feature: string) {
    return this.db.prepare(
      `SELECT knowledge.* FROM knowledge JOIN jobs USING(issue) LEFT JOIN github_intake USING(issue)
       WHERE feature=? AND jobs.hold IS NOT 'security' AND github_intake.pending IS NOT 1 ORDER BY knowledge.id`,
    ).all(feature);
  }
  prepareStop(
    job: Job,
    ref: string,
    next: Parameters<Queue["release"]>[2],
    mode: "normal" | "if-absent" = "normal",
  ) {
    this.tx(() => {
      const j = this.get(job.issue);
      const interrupt = next.stage === "blocked" && next.hold === "interrupted";
      if (j?.stage !== "working" || j.attempt !== job.attempt) {
        // A peer may have retired this generation after the interrupt read.
        if (interrupt) return;
        throw Error("Invalid stop");
      }
      if (
        !ref.trim() ||
        (next.stage === "qa"
          ? !/^[a-f0-9]{40}$/.test(next.sha)
          : !next.reason.trim())
      ) throw Error("Invalid stop");
      const saved = this.stopPlan(job);
      if (saved) {
        // A retry of a volatile hold has no authority to supersede a
        // decision committed by another observer before this transaction.
        if (mode === "if-absent") return;
        if (!interrupt) throw Error("Already stopping");
        if (preserveHold(saved.next)) return;
        // The emergency owns the visible stop reason, but cannot clear
        // a previously recorded quota stop for the same attempt.
        if (
          saved.next.stage === "blocked" && saved.next.hold === quotaHold.hold
        ) {
          this.db.prepare(
            "INSERT OR REPLACE INTO interrupted_quota VALUES(?,?)",
          ).run(job.issue, job.attempt);
        }
        ref = saved.ref;
      } else {
        // The supervisor may stop the job between publishing a checkpoint
        // and returning its reference to the role driver.
        const change = this.latestChange(job.issue);
        if (change?.attempt === job.attempt) {
          if (next.stage === "qa" && ref !== change.ref) {
            throw Error("Changed QA checkpoint");
          }
          ref = change.ref;
        }
      }
      const encoded = JSON.stringify({ ref, next });
      if (!savedStopPlan(encoded)) throw Error("Invalid stop");
      this.db.prepare("INSERT OR REPLACE INTO stops VALUES(?,?,?)").run(
        job.issue,
        job.attempt,
        encoded,
      );
    });
  }
  // Diagnostic only. A peer can replace the stop plan or finish retirement
  // while a synchronous host call is in flight. Never attach to its successor.
  noteRetirementWait(
    job: Job,
    plan: NonNullable<ReturnType<Queue["stopPlan"]>>,
    step: RetirementWait,
  ) {
    this.db.prepare(`INSERT INTO retirement_wait(issue,attempt,step)
      SELECT issue,attempt,? FROM stops WHERE issue=? AND attempt=? AND plan=?
      ON CONFLICT(issue) DO UPDATE SET step=excluded.step
      WHERE retirement_wait.step<>excluded.step`).run(
      step,
      job.issue,
      job.attempt,
      JSON.stringify(plan),
    );
    return false;
  }
  stopPlan(job: Job) {
    const r = this.db.prepare(
      "SELECT plan FROM stops WHERE issue=? AND attempt=?",
    ).get(job.issue, job.attempt);
    if (!r) return null;
    const plan = savedStopPlan(r.plan);
    if (!plan) throw Error("Invalid saved stop");
    return plan;
  }
  // Retain positive evidence independently of stop plans, which an emergency
  // can replace. Ignore inventory observations for unrelated generations.
  recordWorkspaceStart(generation: string) {
    return this.tx(() => {
      const row = this.db.prepare(
        "SELECT issue,attempt FROM jobs WHERE stage='working' AND issue||'/'||attempt=?",
      ).get(generation);
      if (!row) return false;
      this.db.prepare("INSERT OR IGNORE INTO workspace_starts VALUES(?,?)")
        .run(row.issue, row.attempt);
      return true;
    });
  }
  // Checkpoint transfer requires positive evidence of a managed start.
  // Sessions alone cannot identify the manager that owns the bytes.
  managedWorkspace(
    job: Pick<Job, "issue" | "attempt">,
    lineage: string,
    phase: "active" | "exited",
  ) {
    return !!this.db.prepare(`SELECT 1 FROM workspace_manager_binding b
      JOIN managed_claims c ON c.generation=?
      JOIN workspace_starts s ON s.issue=? AND s.attempt=?
      WHERE b.id=1 AND b.lineage=? AND c.outcome IS ?`).get(
      job.issue + "/" + job.attempt,
      job.issue,
      job.attempt,
      lineage,
      phase === "active" ? null : "exited",
    );
  }
  // The slot stays occupied until the caller has confirmed workspace cleanup.
  release(
    job: Job,
    checkpoint: string,
    next: { stage: "qa"; sha: string } | {
      stage: "blocked" | "reporter" | "failed";
      reason: string;
      hold?: "spec" | "quota" | "interrupted" | "handoff" | "github-check";
    },
    outcome?: "exited" | "never-started",
    lineage?: string,
  ) {
    if (
      !checkpoint.trim() ||
      (next.stage === "qa"
        ? !/^[a-f0-9]{40}$/.test(next.sha)
        : !next.reason.trim())
    ) throw Error("Missing checkpoint, SHA or reason");
    return this.tx(() => {
      if (!this.managerMatches(lineage)) return false;
      const saved = this.stopPlan(job);
      if (
        saved && (saved.ref !== checkpoint ||
          JSON.stringify(saved.next) !== JSON.stringify(next))
      ) {
        throw Error("Stop plan changed");
      }
      // A never-created workspace cannot have produced any work. Check inside
      // the release transaction so another observer's evidence cannot race it.
      if (
        outcome === "never-started" &&
        (next.stage !== "blocked" ||
          startEvidence(this.db)(job.issue, job.attempt))
      ) return false;
      if (
        this.mode() === "emergency" &&
        !(next.stage === "blocked" && (next.hold === "interrupted" ||
          (saved && preserveHold(next))))
      ) throw Error("Emergency stop");
      if (lineage !== undefined) {
        if (!saved || (outcome !== "exited" && outcome !== "never-started")) {
          return false;
        }
        if (
          !this.db.prepare(
            "UPDATE managed_claims SET outcome=? WHERE generation=? AND outcome IS NULL",
          ).run(outcome, job.issue + "/" + job.attempt).changes
        ) return false;
      }
      this.db.prepare("DELETE FROM stops WHERE issue=? AND attempt=?").run(
        job.issue,
        job.attempt,
      );
      const current = this.get(job.issue);
      if (current?.hold === "security") {
        if (current.stage !== "working" || current.attempt !== job.attempt) {
          throw Error("Stale claim");
        }
        this.db.prepare("UPDATE jobs SET stage='blocked' WHERE issue=?").run(
          job.issue,
        );
        this.recordHistory(job.issue, "blocked", "security");
        return;
      }
      if (current?.hold === "human-closed") {
        if (current.stage !== "working" || current.attempt !== job.attempt) {
          throw Error("Stale claim");
        }
        this.humanClose(job.issue, checkpoint);
        return;
      }
      if (current?.hold === "handoff") {
        next = { stage: "blocked", hold: "handoff", reason: "human handoff" };
      }
      if (this.github.get(job.issue) && next.stage !== "blocked") {
        next = {
          stage: "blocked",
          hold: "github-check",
          reason: "GitHub update",
        };
      }
      if (next.stage === "qa") {
        const reason = this.expiredChoice(job.issue);
        if (reason) next = { stage: "blocked", hold: "spec", reason };
      }
      const changed = this.db.prepare(
        `UPDATE jobs SET stage=?,expected=NULL,checkpoint=?,sha=coalesce(?,sha),reason=?,hold=?
      WHERE issue=? AND stage='working' AND attempt=?`,
      ).run(
        next.stage === "failed" ? "blocked" : next.stage,
        checkpoint,
        next.stage === "qa" ? next.sha : null,
        next.stage !== "qa" ? next.reason : null,
        next.stage === "blocked" ? next.hold ?? null : null,
        job.issue,
        job.attempt,
      ).changes;
      if (!changed) throw Error("Stale claim");
      if (next.stage === "failed") {
        this.recordFailure(
          job.issue,
          next.reason,
          "worker:" + next.reason.trim(),
        );
        return;
      }
      if (
        lineage !== undefined && outcome && next.stage === "blocked" &&
        workspaceRecovery(next.reason, next.hold)
      ) {
        this.db.prepare("INSERT INTO workspace_retirements VALUES(?,?)").run(
          job.issue + "/" + job.attempt,
          retirementDigest(this.get(job.issue)!, lineage, outcome),
        );
      }
      this.log(job.issue, next.stage, JSON.stringify({ checkpoint, ...next }));
    });
  }
  private pendingQuota(issue: number, attempt: number) {
    return !!this.db.prepare(
      "SELECT 1 FROM interrupted_quota WHERE issue=? AND attempt=?",
    ).get(issue, attempt);
  }
  // Called only after the supervisor has independently verified availability.
  // Confirming quota does not release an interruption or authorize a start.
  confirmInterruptedQuota(
    issue: number,
    attempt: number,
    changeId: string,
    modeRevision?: number,
    gate?: ContractQuota,
  ) {
    return this.tx(() => {
      const j = this.get(issue);
      if (
        !changeId.trim() || this.mode() !== "running" ||
        (modeRevision !== undefined && modeRevision !== this.modeRevision()) ||
        j?.stage !== "blocked" || j.hold !== "interrupted" ||
        j.attempt !== attempt ||
        this.github.restricted(issue) || !this.pendingQuota(issue, attempt) ||
        (gate !== undefined && !gate.validFor(this.contracts)) ||
        !this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(
          issue,
          changeId.trim(),
        ).changes
      ) return false;
      if (
        this.db.prepare(
          "DELETE FROM interrupted_quota WHERE issue=? AND attempt=?",
        ).run(issue, attempt).changes !== 1
      ) throw Error("Quota hold changed");
      this.recordHistory(
        issue,
        "quota-restored",
        JSON.stringify({ attempt, changeId: changeId.trim() }),
      );
      return true;
    });
  }
  resume(
    issue: number,
    changeId: string,
    reason: string,
    from: "blocked" | "reporter" | "closed" = "blocked",
    expected?: Pick<Job, "attempt" | "hold" | "reason"> & {
      gate?: ContractQuota;
      modeRevision?: number;
    },
  ) {
    return this.continueJob(issue, changeId, reason, from, expected);
  }
  workspaceReview(issue: number) {
    const j = this.get(issue);
    if (
      j?.stage !== "blocked" || !workspaceRecovery(j.reason, j.hold) ||
      this.mode() !== "running" ||
      this.pendingQuota(issue, j.attempt) || this.github.restricted(issue) ||
      this.stopPlan(j)
    ) return;
    return retirementReview(
      this,
      this.db,
      j,
      this.revision(issue),
      this.modeRevision(),
    );
  }
  restoreWorkspace(
    issue: number,
    revision: number,
    source: string,
    id: string,
    reason: string,
  ) {
    return this.inCommand && revision === this.revision(issue) &&
      this.continueJob(
        issue,
        "workspace/recovery/" + id,
        reason,
        "blocked",
        undefined,
        { workspace: source },
      );
  }
  assignmentReleased(issue: number, revision: number, changeId: number) {
    return this.continueJob(
      issue,
      "github/unassigned/" + changeId,
      "assignment released",
      "blocked",
      undefined,
      { revision },
    );
  }
  reporterResponse(
    issue: number,
    commentId: number,
    question: number,
    proof?: AnswerProof,
  ) {
    return this.continueJob(
      issue,
      "github/comment/" + commentId,
      "reporter response",
      "reporter",
      undefined,
      { question, proof },
    );
  }
  private continueJob(
    issue: number,
    changeId: string,
    reason: string,
    from: "blocked" | "reporter" | "closed",
    expected?: Pick<Job, "attempt" | "hold" | "reason"> & {
      gate?: ContractQuota;
      modeRevision?: number;
    },
    evidence?: { workspace: string } | {
      target: ClosedTarget;
      reviewedAt: string;
    } | {
      revision: number;
    } | {
      question: number;
      proof?: AnswerProof;
    },
  ) {
    changeId = changeId.trim();
    if (!changeId || !reason.trim()) throw Error("Change required");
    return this.tx(() => {
      const j = this.get(issue);
      if (
        j?.stage !== from || j.hold === "security" ||
        (from === "blocked" && this.pendingQuota(issue, j.attempt)) ||
        (j.hold === "human-closed"
          ? this.github.get(issue)
          : this.github.restricted(issue) &&
            !(from === "closed" && this.github.stateWrites.ownedClose(issue)))
      ) return false;
      if (
        (expected || evidence || from === "closed") &&
        this.mode() === "emergency"
      ) return false;
      if (
        from === "closed" && j.hold === "human-closed" && this.proposed(issue)
      ) return false;
      const restoring = evidence && "workspace" in evidence;
      if (restoring) {
        if (
          !evidence.workspace ||
          this.workspaceReview(issue)?.source !== evidence.workspace
        ) return false;
      } else if (
        from === "blocked" && workspaceRecovery(j.reason, j.hold)
      ) return false;
      const reviewed = evidence && "target" in evidence;
      if (reviewed) {
        const now = this.closedTarget(issue);
        if (!now || !sameClosedTarget(now, evidence.target)) {
          return false;
        }
      }
      if (
        expected?.modeRevision !== undefined &&
        (this.mode() !== "running" ||
          expected.modeRevision !== this.modeRevision())
      ) return false;
      if (evidence && "revision" in evidence) {
        if (
          j.hold !== "assigned" || this.revision(issue) !== evidence.revision
        ) return false;
      } else if (j.hold === "assigned") return false;
      if (evidence && "question" in evidence) {
        // Legacy fixture questions have no GitHub intake. A tracked Issue
        // requires a reviewed signed notice, never an asserted reporter ID.
        if (!evidence.proof && this.github.approvedVersion(issue)) return false;
        if (
          !this.outbox.confirmedQuestion(issue, j.attempt, evidence.question)
        ) return false;
        if (evidence.proof) {
          const { candidate, updatedAt } = evidence.proof;
          if (
            candidate.issue !== issue || candidate.attempt !== j.attempt ||
            changeId !== "github/comment/" + candidate.comment ||
            !timestamp(updatedAt) || updatedAt < candidate.approvedAt ||
            updatedAt < candidate.seen || updatedAt < candidate.updated ||
            !this.github.answers.matches(candidate)
          ) return false;
        }
      } else if (from === "reporter" && j.reason?.startsWith("ask/")) {
        return false;
      }
      if (
        expected && (
          (expected.gate !== undefined &&
            !expected.gate.validFor(this.contracts)) ||
          j.attempt !== expected.attempt ||
          j.hold !== expected.hold || j.reason !== expected.reason
        )
      ) return false;
      if (
        j.hold === "spec" && j.reason?.startsWith("knowledge/") && !expected
      ) {
        return false;
      }
      if (
        !this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(
          issue,
          changeId,
        ).changes
      ) return false;
      if (j.hold === "human-closed") {
        this.log(
          issue,
          "reopen-proposed",
          JSON.stringify({ changeId, reason }),
        );
        return reviewed === true;
      }
      if (evidence && "question" in evidence && evidence.proof) {
        this.github.answers.complete(evidence.proof);
      }
      // An interruption does not establish that the earlier failure changed.
      const retain = restoring || j.hold === "interrupted" ||
        j.hold === "quota";
      if (!retain) {
        this.db.prepare("DELETE FROM failure_signals WHERE issue=?").run(issue);
      }
      this.db.prepare(
        "UPDATE jobs SET stage='queued',reason=NULL,hold=NULL,failures=?,expected=NULL WHERE issue=?",
      ).run(retain ? j.failures : 0, issue);
      this.log(
        issue,
        from === "closed" ? "reopened" : "resumed",
        JSON.stringify({
          changeId,
          reason,
          reassessment: reviewed
            ? {
              intake: evidence.target.intake,
              followupRevision: evidence.target.followupRevision,
              updatedAt: evidence.reviewedAt,
            }
            : undefined,
        }),
      );
      return true;
    });
  }
  // Called on a trusted PR synchronization event before processing further results.
  changeHead(issue: number, previous: string, sha: string) {
    if (!/^[a-f0-9]{40}$/.test(sha) || sha === previous) return false;
    return this.tx(() => {
      const state = this.reviewState(issue);
      if (!state || state.job.sha !== previous) return false;
      this.reviseQA(issue, state.suspended, sha, null, "head", sha);
      return true;
    });
  }
  // Bind each run/attempt once, on scheduling, never on receipt of a result.
  plan(issue: number, run: string) {
    const row = this.db.prepare(
      "SELECT plan FROM plans WHERE issue=? AND run=?",
    ).get(issue, run);
    return row ? JSON.parse(String(row.plan)) : undefined;
  }
  // A peer can observe a rerun after the final HTTP read, without changing
  // the issue revision. Recheck under the same writer lock as the decision.
  workflowAdvanced(
    issue: number,
    run: string,
    sha: string,
    pr: number,
  ) {
    return this.workflowWait(issue, run, sha, pr) !== undefined;
  }
  private workflowWait(
    issue: number,
    run: string,
    sha: string,
    pr: number,
  ): "checks" | "workflowFailed" | undefined {
    const plan = this.plan(issue, run) as
      | import("./actions.ts").Plan
      | undefined;
    if (!plan) return;
    const newer = this.db.prepare(
      `SELECT f.attempt AS failed FROM workflow_attempts pin
      LEFT JOIN workflow_nonpassing f ON f.repository=pin.repository
          AND f.workflow=pin.workflow AND f.pr=pin.pr AND f.sha=pin.sha
          AND f.run=pin.run AND f.attempt=pin.attempt
      WHERE pin.pr=? AND pin.sha=? AND pin.run=? AND
        (pin.attempt>? OR ${ambiguousRun} OR f.attempt IS NOT NULL OR EXISTS(
          SELECT 1 FROM workflow_attempts other WHERE other.repository=pin.repository
          AND other.workflow=pin.workflow AND other.pr=pin.pr AND other.sha=pin.sha
          AND other.run>pin.run
        ) OR EXISTS(
          SELECT 1 FROM workflow_run_counts c WHERE c.repository=pin.repository
          AND c.workflow=pin.workflow AND c.pr=pin.pr AND c.sha=pin.sha
          AND c.total>(SELECT count(*) FROM workflow_attempts a
            WHERE a.repository=c.repository AND a.workflow=c.workflow
            AND a.pr=c.pr AND a.sha=c.sha)
        )) ORDER BY f.attempt DESC LIMIT 1`,
    );
    let changed = false;
    for (const p of [plan, ...Object.values(plan.checkRuns ?? {})]) {
      if (!p) continue;
      const status = newer.get(pr, sha, p.runId, p.attempt);
      if (status?.failed === p.attempt && status) return "workflowFailed";
      if (status) changed = true;
    }
    return changed ? "checks" : undefined;
  }
  // GitHub's run-level list can include earlier attempts. A previously
  // corroborated ID must not migrate to another attempt, even after restart.
  bindArtifactOrigins(
    target: {
      repositoryId: number;
      headRepositoryId: number;
      workflowId: number;
      sha: string;
    },
    run: { runId: number; attempt: number },
    files: ReadonlyMap<number, { digest: string; size: number }>,
    window?: FormalWindow,
  ) {
    return this.tx(() => {
      if (window && formalExpired(window)) return false;
      const lookup = this.db.prepare(
        "SELECT * FROM github_artifact_origins WHERE repository=? AND artifact=?",
      );
      const pending: number[] = [];
      for (const [id, file] of files) {
        const prior = lookup.get(target.repositoryId, id);
        if (!prior) pending.push(id);
        else if (
          prior.workflow !== target.workflowId ||
          prior.head_repository !== target.headRepositoryId ||
          prior.sha !== target.sha || prior.run !== run.runId ||
          prior.attempt !== run.attempt ||
          prior.digest !== file.digest || prior.bytes !== file.size
        ) return false;
      }
      const save = this.db.prepare(
        "INSERT INTO github_artifact_origins VALUES(?,?,?,?,?,?,?,?,?)",
      );
      for (const id of pending) {
        const file = files.get(id)!;
        save.run(
          target.repositoryId,
          id,
          target.workflowId,
          target.headRepositoryId,
          target.sha,
          run.runId,
          run.attempt,
          file.digest,
          file.size,
        );
      }
      if (window && formalExpired(window)) {
        throw Error("Artifact approval expired");
      }
      return true;
    });
  }
  // Keep positive rerun evidence even when the two independent reads disagree.
  // No approval or execution status can be inferred from these counters.
  observeWorkflowAttempts(
    target: {
      repositoryId: number;
      workflowId: number;
      pr: number;
      sha: string;
    },
    attempts: ReadonlyMap<number, number>,
    reportedCount = attempts.size,
    nonpassing: ReadonlySet<number> = new Set(),
  ) {
    if (
      !attempts.size || !Number.isSafeInteger(reportedCount) ||
      reportedCount < attempts.size
    ) return false;
    const key = [target.repositoryId, target.workflowId, target.pr, target.sha];
    return this.tx(() => {
      // A lost next page may be the only evidence for a newer run.
      this.db.prepare(`INSERT INTO workflow_run_counts VALUES(?,?,?,?,?)
        ON CONFLICT(repository,workflow,pr,sha) DO UPDATE SET total=excluded.total
        WHERE excluded.total>workflow_run_counts.total`).run(
        ...key,
        reportedCount,
      );
      const save = this.db.prepare(
        `INSERT INTO workflow_attempts VALUES(?,?,?,?,?,?)
        ON CONFLICT(repository,workflow,pr,sha,run) DO UPDATE SET attempt=excluded.attempt
        WHERE excluded.attempt>workflow_attempts.attempt`,
      );
      const retire = this.db.prepare(
        `INSERT INTO workflow_nonpassing VALUES(?,?,?,?,?,?)
        ON CONFLICT(repository,workflow,pr,sha,run) DO UPDATE SET attempt=excluded.attempt
        WHERE excluded.attempt>workflow_nonpassing.attempt`,
      );
      for (const [id, attempt] of attempts) {
        save.run(...key, id, attempt);
        if (nonpassing.has(id)) retire.run(...key, id, attempt);
      }
      if (
        attempts.size !== reportedCount || this.db.prepare(
          `SELECT 1 FROM workflow_run_counts WHERE repository=? AND workflow=?
         AND pr=? AND sha=? AND total>?`,
        ).get(...key, reportedCount)
      ) return false;
      const rows = this.db.prepare(`SELECT run,attempt FROM workflow_attempts
        WHERE repository=? AND workflow=? AND pr=? AND sha=?`).all(...key);
      // Older conflicts must not prevent a new, independently identified run.
      const latest = rows.reduce((id, row) => Math.max(id, Number(row.run)), 0);
      // Preserve agreement on failure for corrective work. A later success
      // must belong to a new attempt or run, even after a restart.
      return rows.length === attempts.size &&
        (nonpassing.has(latest) ||
          !this.db.prepare(`SELECT 1 FROM workflow_nonpassing
         WHERE repository=? AND workflow=? AND pr=? AND sha=? AND run=? AND attempt=?`)
            .get(...key, latest, attempts.get(latest)!)) &&
        !this.db.prepare(`SELECT 1 FROM workflow_attempts pin
      WHERE pin.repository=? AND pin.workflow=? AND pin.pr=? AND pin.sha=? AND pin.run=? AND ${ambiguousRun}`)
          .get(...key, latest) &&
        rows.every((r) => attempts.get(Number(r.run)) === r.attempt);
    });
  }
  // A trusted QA scheduling event can precede its current CI snapshot. Remember
  // the newest observation separately: an incomplete plan must never be usable
  // by assess(), but a delayed older schedule must not replace it either.
  private checkSchedule(
    issue: number,
    sha: string,
    plan?: import("./actions.ts").Plan,
    guard?: ScheduleGuard,
  ) {
    type Plan = import("./actions.ts").Plan;
    type Run = Pick<Plan, "runId" | "attempt">;
    const order = (a: Run, b: Run) =>
      a.runId - b.runId || a.attempt - b.attempt;
    const contract = (p: Plan) =>
      JSON.stringify([
        p.enabled,
        p.definitionDigest,
        p.version,
        p.build,
        p.required.toSorted(),
        p.cases.map((c) => [c.os, c.name]),
        p.excluded.windows,
        p.excluded.macos,
        p.excluded.linux,
      ]);
    const saved = this.db.prepare(
      "SELECT plan FROM qa_schedule_waits WHERE issue=? AND sha=?",
    ).get(issue, sha);
    const waiting = saved && JSON.parse(String(saved.plan)) as Plan;
    if (
      waiting && (!plan || order(waiting, plan) > 0 ||
        (order(waiting, plan) === 0 && contract(waiting) !== contract(plan)))
    ) {
      return "ignored";
    }
    const newest = new Map<string, Run>();
    const valid = (pin?: Run): pin is Run =>
      !!pin &&
      [pin.runId, pin.attempt].every((n) => Number.isSafeInteger(n) && n > 0);
    const remember = (p: Plan) => {
      let advanced = false;
      for (const name of p.required) {
        const pin = p.checkRuns?.[name], prior = newest.get(name);
        if (valid(pin) && (!prior || order(pin, prior) > 0)) {
          newest.set(name, pin);
          advanced = true;
        }
      }
      return advanced;
    };
    if (waiting) remember(waiting);
    // Keep ordering across failure, rework, returning to an earlier SHA and restart.
    for (
      const row of this.db.prepare(
        "SELECT plan FROM plans WHERE issue=? AND json_extract(plan,'$.sha')=?",
      ).iterate(issue, sha)
    ) {
      const old = JSON.parse(String(row.plan)) as Plan;
      if (!plan || order(old, plan) >= 0) return "ignored";
      remember(old);
    }
    // Legacy plans can omit check pins. Formal schedules must remember the
    // first partial observation even when no check has yet returned a pin.
    if (!plan || (!newest.size && !plan.definitionDigest)) return "ready";
    const incomplete = plan.required.some((name) => {
      const pin = plan.checkRuns?.[name], prior = newest.get(name);
      return !valid(pin) || (prior && order(pin, prior) < 0);
    });
    if (!incomplete) return "ready";
    // Preserve advances in other checks even when one of the pins is stale.
    const advanced = remember(plan);
    if (waiting && order(plan, waiting) === 0 && !advanced) return "ignored";
    const record = JSON.stringify({
      ...plan,
      checkRuns: Object.fromEntries(newest),
    });
    if (guard && formalExpired(guard)) return "ignored";
    this.db.prepare(
      "INSERT OR REPLACE INTO qa_schedule_waits VALUES(?,?,?)",
    ).run(issue, sha, record);
    return "incomplete";
  }
  private scheduleCurrent(issue: number, guard?: ScheduleGuard) {
    return !guard ||
      (!formalExpired(guard) && this.mode() !== "emergency" &&
        this.modeRevision() === guard.modeRevision &&
        this.revision(issue) === guard.revision &&
        !this.github.restricted(issue));
  }
  expect(
    issue: number,
    sha: string,
    run: string,
    plan?: import("./actions.ts").Plan,
    guard?: ScheduleGuard,
  ) {
    if (!run.trim()) return false;
    return this.tx(() => {
      if (!this.scheduleCurrent(issue, guard)) return false;
      const state = this.reviewState(issue);
      if (!state || state.job.sha !== sha) return false;
      if (this.suspendChoice(issue)) return false;
      if (guard && formalExpired(guard)) return false;
      const status = this.checkSchedule(issue, sha, plan, guard);
      if (status === "ready" && guard && formalExpired(guard)) return false;
      if (status === "ignored") return false;
      if (status === "incomplete") {
        this.reviseQA(
          issue,
          state.suspended,
          sha,
          null,
          "expect",
          JSON.stringify({ sha, run, status }),
          "required CI schedule incomplete",
        );
        return false;
      }
      if (
        !this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(
          issue,
          "qa:" + run,
        ).changes
      ) return false;
      if (plan) {
        this.db.prepare(
          "DELETE FROM qa_schedule_waits WHERE issue=? AND sha=?",
        ).run(issue, sha);
        this.db.prepare("INSERT INTO plans VALUES(?,?,?)").run(
          issue,
          run,
          JSON.stringify(plan),
        );
      }
      this.reviseQA(
        issue,
        state.suspended,
        sha,
        run,
        "expect",
        JSON.stringify({ sha, run }),
      );
      return true;
    });
  }
  // A required check or approved policy can change without a new run ID.
  // Keep the immutable pins for comparison, but retract the review notice.
  suppressMergedNotice(
    issue: number,
    pr: number,
    sha: string,
    revision: number,
    modeRevision: number,
    currentSweep?: () => boolean,
  ) {
    return this.tx(() => {
      const proof = this.reviewProof(issue);
      if (
        (currentSweep && !currentSweep()) || !proof || proof.pr !== pr ||
        proof.sha !== sha ||
        this.revision(issue) !== revision ||
        this.modeRevision() !== modeRevision || this.mode() !== "running" ||
        this.github.restricted(issue) ||
        this.dashboardPublications(issue)[0]?.publication !== pr
      ) return false;
      this.outbox.withdrawReview(issue);
      this.formalWaits.markMerged(issue, revision);
      return true;
    });
  }
  invalidateFormalReview(
    issue: number,
    run: string,
    revision: number,
    modeRevision: number,
    reason:
      | "QA policy changed"
      | "formal checks no longer passing"
      | "formal evidence unavailable"
      | "formal approval changed",
    currentSweep?: () => boolean,
  ) {
    return this.tx(() => {
      if (currentSweep && !currentSweep()) return false;
      const proof = this.reviewProof(issue);
      if (
        proof?.run !== run || this.revision(issue) !== revision ||
        this.modeRevision() !== modeRevision || this.mode() === "emergency" ||
        this.github.restricted(issue)
      ) return false;
      this.reviseQA(
        issue,
        false,
        proof.sha,
        run,
        "expect",
        JSON.stringify({ sha: proof.sha, run, reason }),
        reason,
      );
      return true;
    });
  }
  // A required workflow can be rerun without a new QA execution.
  advanceCheck(
    issue: number,
    run: string,
    sha: string,
    name: string,
    prior: CheckPin,
    next: CheckPin,
  ) {
    return this.advanceChecks(issue, run, sha, [{ name, prior, next }]);
  }
  advanceChecks(
    issue: number,
    run: string,
    sha: string,
    changes: readonly CheckChange[],
    guard?: ScheduleGuard,
  ) {
    if (
      !changes.length ||
      new Set(changes.map((c) => c.name)).size !== changes.length
    ) return false;
    return this.tx(() => {
      if (!this.scheduleCurrent(issue, guard)) return false;
      const state = this.reviewState(issue);
      if (!state || state.expected !== run || state.job.sha !== sha) {
        return false;
      }
      const plan = this.plan(issue, run);
      if (!plan || plan.sha !== sha) return false;
      const details: string[] = [];
      for (const { name, prior, next } of changes) {
        const current = plan.checkRuns?.[name];
        if (
          !current || !name.trim() || !plan.required.includes(name) ||
          current.runId !== prior.runId || current.attempt !== prior.attempt ||
          ![prior.runId, prior.attempt, next.runId, next.attempt].every((n) =>
            Number.isSafeInteger(n) && n > 0
          ) ||
          next.runId < current.runId ||
          (next.runId === current.runId && next.attempt <= current.attempt)
        ) return false;
        const check = { runId: next.runId, attempt: next.attempt };
        plan.checkRuns[name] = check;
        details.push(
          JSON.stringify({ sha, run, name, prior: current, next: check }),
        );
      }
      if (!this.scheduleCurrent(issue, guard)) return false;
      this.db.prepare("UPDATE plans SET plan=? WHERE issue=? AND run=?").run(
        JSON.stringify(plan),
        issue,
        run,
      );
      for (const detail of details) {
        this.reviseQA(issue, state.suspended, sha, run, "check-rerun", detail);
      }
      return true;
    });
  }
  // A snapshot assembled by the control plane, never by issue text or PR code.
  result(
    issue: number,
    r: Result,
    expectedPlan?: object,
    expectedRevision?: number,
    expectedMode?: number,
    window?: FormalWindow,
  ) {
    return this.tx(() => {
      const job = this.get(issue);
      if (
        (window && formalExpired(window)) || !job || job.stage !== "qa" ||
        job.sha !== r.sha ||
        (expectedMode !== undefined && this.modeRevision() !== expectedMode) ||
        (expectedRevision !== undefined &&
          (this.revision(issue) !== expectedRevision ||
            this.mode() === "emergency")) ||
        job.expected !== r.run || !r.run.trim() ||
        (expectedPlan !== undefined &&
          JSON.stringify(this.plan(issue, r.run)) !==
            JSON.stringify(expectedPlan))
      ) {
        return "ignored";
      }
      if (this.suspendChoice(issue)) return "ignored";
      const previous = this.db.prepare(
        "SELECT detail FROM history WHERE issue=? AND event='result' ORDER BY id DESC LIMIT 1",
      ).get(issue);
      // A PR update can invalidate the last result without changing its run.
      // Record the first fresh confirmation even when its payload is identical.
      const waitReason = r.mode !== "enforce"
        ? r.mode
        : r.holdReason ?? "verification incomplete";
      const originDigest = resultOriginDigest(this.db, r.evidence);
      if (originDigest === null) return "ignored";
      const detail = (stage: Stage) =>
        JSON.stringify({ stage, ...r, originDigest });
      if (
        job.reason === waitReason &&
        previous?.detail === detail("qa")
      ) {
        return "ignored";
      }
      let stage: Stage = "qa";
      if (
        r.ci === "failed" ||
        (r.mode === "enforce" && r.qa === "failed" &&
          r.evidenceVerified === true)
      ) stage = "queued";
      else if (
        r.mode === "enforce" && r.ci === "passed" && r.qa === "passed" &&
        r.evidenceVerified === true && r.regressionVerified === true &&
        r.reviewClear === true
      ) stage = "review";
      if (stage !== "qa") {
        // A previously corroborated review cannot be restored from a
        // different or missing origin ledger on the same execution.
        if (stage === "review") {
          const prior = this.db.prepare(
            `SELECT json_extract(detail,'$.originDigest') AS digest
            FROM history WHERE issue=? AND event='result'
            AND json_extract(detail,'$.stage')='review'
            AND json_extract(detail,'$.run')=? AND json_extract(detail,'$.sha')=?
            AND json_extract(detail,'$.originDigest') IS NOT NULL
            ORDER BY id DESC LIMIT 1`,
          ).get(issue, r.run, r.sha);
          if (prior && prior.digest !== originDigest) return "ignored";
        }
        const pr = managedPublication(this.db, issue, r.sha);
        const evidence = r.evidence as
          | { provenance?: { pr?: unknown } }
          | undefined;
        if (pr !== undefined && (!pr || evidence?.provenance?.pr !== pr)) {
          return "ignored";
        }
        const reviewedPr = evidence?.provenance?.pr;
        if (
          typeof reviewedPr === "number" &&
          this.workflowAdvanced(issue, r.run, r.sha, reviewedPr)
        ) return "ignored";
      }
      if (window && formalExpired(window)) return "ignored";
      if (stage === "queued") {
        this.outbox.withdrawWork(issue);
        stage = this.recordFailure(
          issue,
          r.ci === "failed" ? "required CI" : "formal QA",
          "qa:" + r.sha,
        );
      }
      if (stage === "qa") {
        this.db.prepare("UPDATE jobs SET reason=? WHERE issue=?").run(
          waitReason,
          issue,
        );
      }
      if (stage === "review") {
        this.db.prepare("UPDATE jobs SET stage=?,reason=NULL WHERE issue=?")
          .run(
            stage,
            issue,
          );
      }
      this.log(issue, "result", detail(stage));
      return stage;
    });
  }
}
