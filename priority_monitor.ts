import { priorityBreakdown } from "./priority_evidence.ts";
import type { DatabaseSync } from "node:sqlite";
import { unconfirmedClosures } from "./github_followups.ts";
import { priorityModel, type PriorityRules } from "./priority_model.ts";
import { beforeDeadline } from "./service_deadline.ts";
import type { Factors } from "./triage.ts";
import type { Queue } from "./queue.ts";
type Subject = {
  issue: number;
  revision: number;
  intakeRevision: number;
  modeRevision: number;
  policy: string;
};
type Assessment = Subject & {
  authority: string;
  record: number;
  expires: number;
  factors: Factors;
};
export type RankingOptions = {
  authority: string;
  rules: PriorityRules;
  limit: number;
  timeoutMs: number;
  // Read-only. A record is immutable and increases per authority and issue.
  read: (
    subject: Readonly<Subject>,
    signal: AbortSignal,
  ) => Promise<Assessment | null>;
};
type Model = ReturnType<typeof priorityModel>;

export class PriorityReviews {
  constructor(
    private db: DatabaseSync,
    private queue: Queue,
    private tx: <T>(fn: () => T) => T,
    private change: (issue: number, priority: number, reason: string) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS priority_models(
 policy TEXT PRIMARY KEY,definition TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS priority_reviews(
 issue INTEGER NOT NULL,authority TEXT NOT NULL,record INTEGER NOT NULL,
 policy TEXT NOT NULL,result_revision INTEGER NOT NULL,decision TEXT NOT NULL,PRIMARY KEY(issue,authority,record))`);
  }
  breakdown() {
    return priorityBreakdown(this.db);
  }
  candidates(after: number, limit: number) {
    return this.db.prepare(
      `SELECT j.issue,coalesce((SELECT max(id) FROM history WHERE issue=j.issue),0) revision,
 coalesce(g.revision,0) intakeRevision,(SELECT revision FROM mode_revision WHERE id=1) modeRevision
 FROM jobs j LEFT JOIN github_intake g USING(issue)
 WHERE j.issue>? AND j.hold IS NULL AND j.stage='queued' AND j.manual IS NULL
 AND g.pending IS NOT 1 AND g.assigned IS NOT 1 AND g.state IS NOT 'closed'
 AND NOT EXISTS(SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=j.issue)
 AND NOT EXISTS(SELECT 1 FROM github_rechecks w WHERE w.issue=j.issue AND w.github_revision=coalesce(g.revision,0))
 AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.issue=j.issue AND o.target='github'
 AND o.event='reopened' AND o.receipt IS NULL AND o.withdrawn=0)
 ORDER BY j.issue LIMIT ?`,
    ).all(after, limit) as Omit<Subject, "policy">[];
  }
  current(subject: Readonly<Subject>) {
    const row = this.candidates(subject.issue - 1, 1)[0];
    return row?.issue === subject.issue && row.revision === subject.revision &&
      row.intakeRevision === subject.intakeRevision &&
      row.modeRevision === subject.modeRevision &&
      this.queue.mode() === "running";
  }
  apply(
    subject: Readonly<Subject>,
    approval: Assessment,
    authority: string,
    model: Model,
    signal: AbortSignal,
    deadline: number,
  ) {
    const { issue, revision, intakeRevision, modeRevision, policy } = subject;
    const { record, expires } = approval;
    if (
      approval.issue !== issue || approval.revision !== revision ||
      approval.intakeRevision !== intakeRevision ||
      approval.modeRevision !== modeRevision ||
      approval.authority !== authority || approval.policy !== policy ||
      policy !== model.digest ||
      !Number.isSafeInteger(record) || record < 1 ||
      !Number.isSafeInteger(expires)
    ) return "waiting";
    const { severity, impact, frequency, workaround, release } =
      approval.factors;
    const facts = { severity, impact, frequency, workaround, release };
    const expired = () =>
      signal.aborted || performance.now() >= deadline || Date.now() >= expires;
    return this.tx(() => {
      if (!this.current(subject)) return "waiting";
      const now = Date.now();
      const ageSeconds = this.queue.agingAlerts.ages(new Date(now), issue).get(
        issue,
      );
      if (ageSeconds === undefined || now >= expires) return "waiting";
      const factors = { ...facts, ageSeconds };
      const result = model.evaluate(factors);
      const prior = this.db.prepare(
        "SELECT record FROM priority_reviews WHERE issue=? AND authority=? ORDER BY record DESC LIMIT 1",
      ).get(issue, authority);
      if (prior && Number(prior.record) >= record) return "waiting";
      const previous = this.queue.get(issue)!.priority;
      const decision = JSON.stringify({
        previous,
        ...subject,
        authority,
        record,
        expires,
        assessed: now,
        factors,
        ...result,
      });
      if (expired()) return "waiting";
      this.db.prepare("INSERT OR IGNORE INTO priority_models VALUES(?,?)").run(
        policy,
        model.definition,
      );
      if (
        this.db.prepare("SELECT definition FROM priority_models WHERE policy=?")
          .get(policy)?.definition !== model.definition
      ) throw Error("Missing ranking policy");
      if (previous !== result.priority) {
        this.change(issue, result.priority, decision);
      }
      const saved = this.db.prepare(
        "INSERT INTO priority_reviews VALUES(?,?,?,?,?,?)",
      ).run(
        issue,
        authority,
        record,
        policy,
        this.queue.revision(issue),
        decision,
      );
      if (saved.changes !== 1) throw Error("Missing priority assessment");
      // Writing the history and delivery intents can exhaust the remaining
      // window. Throw to roll back the entire transaction, including the
      // record that prevents a second application.
      if (expired()) throw Error("Priority assessment expired during commit");
      return "processed";
    });
  }
}
export function rankingPage(
  q: Queue,
  options: RankingOptions,
  signal: AbortSignal,
) {
  const { limit, timeoutMs, authority, read } = options;
  if (
    typeof authority !== "string" || !/^[\w.:-]{1,128}$/.test(authority) ||
    typeof read !== "function" ||
    !Number.isInteger(limit) || limit < 1 || limit > 100 ||
    !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
  ) throw Error("Invalid ranking schedule");
  const model = priorityModel(options.rules);
  return async (after: number) => {
    const page = q.priorities.candidates(after, limit);
    let failed = false, changed = false, held = false;
    for (const candidate of page) {
      if (
        signal.aborted || q.modeRevision() !== candidate.modeRevision ||
        q.mode() !== "running"
      ) return { next: null, state: "waiting" as const, stopped: true };
      const subject = Object.freeze({ ...candidate, policy: model.digest });
      const deadline = performance.now() + timeoutMs;
      try {
        if (!q.priorities.current(subject)) continue;
        const approval = await beforeDeadline(
          deadline,
          (s) => read(subject, s),
          signal,
        );
        if (!approval) continue;
        const state = q.priorities.apply(
          subject,
          approval,
          authority,
          model,
          signal,
          deadline,
        );
        if (state === "processed") changed = true;
        else held = true;
      } catch {
        failed = true;
      }
    }
    return {
      next: page.at(-1)?.issue ?? null,
      state: failed
        ? "unavailable" as const
        : held
        ? "waiting" as const
        : changed
        ? "processed" as const
        : "idle" as const,
    };
  };
}
