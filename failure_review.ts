import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Queue } from "./queue.ts";
import type { Principal } from "./controls.ts";

// Local read-only index from the independent reviewer. It must vouch for
// both measurements and explicitly clear the summary for decision makers.
export type ChangeEvidence = Readonly<{
  authority: string;
  record: number;
  issue: number;
  revision: number;
  attempt: number;
  hold: "limit" | "unchanged";
  kind: "environment" | "implementation" | "reproduction";
  summary: string;
  before: string;
  after: string;
  expires: number;
}>;
export type FailureReview = {
  authority: string;
  read: (issue: number) => ChangeEvidence | null;
};
const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const fingerprint = (value: string) =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

export class FailureReviews {
  constructor(private q: Queue, private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS failure_reviews(
    issue INTEGER NOT NULL,revision INTEGER NOT NULL,authority TEXT NOT NULL,
    record INTEGER NOT NULL,source TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,
    PRIMARY KEY(issue,revision),UNIQUE(authority,record))`);
  }
  record(issue: number, revision: number) {
    return this.db.prepare(
      "SELECT authority,record,source,actor,reason FROM failure_reviews WHERE issue=? AND revision=?",
    ).get(issue, revision);
  }
  private current(issue: number, policy: FailureReview) {
    const q = this.q, job = q.get(issue);
    if (
      !job || job.stage !== "blocked" ||
      (job.hold !== "limit" && job.hold !== "unchanged") ||
      q.mode() !== "running" || q.github.restricted(issue)
    ) return;
    const revision = q.revision(issue), modeRevision = q.modeRevision();
    const e = structuredClone(policy.read(issue));
    if (
      q.revision(issue) !== revision || q.modeRevision() !== modeRevision ||
      !e || typeof e.authority !== "string" || !e.authority.trim() ||
      e.authority !== policy.authority ||
      !Number.isSafeInteger(e.record) || e.record <= 0 || e.issue !== issue ||
      e.revision !== revision ||
      e.attempt !== job.attempt || e.hold !== job.hold ||
      !Number.isSafeInteger(e.expires) || e.expires <= Date.now() ||
      !["environment", "implementation", "reproduction"].includes(e.kind) ||
      typeof e.summary !== "string" || !e.summary.trim() ||
      e.summary.length > 300 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(e.summary) ||
      !fingerprint(e.before) || !fingerprint(e.after) || e.before === e.after ||
      this.db.prepare(
        "SELECT 1 FROM failure_reviews WHERE authority=? AND record=?",
      ).get(e.authority, e.record)
    ) return;
    const source = digest([
      issue,
      revision,
      modeRevision,
      e.authority,
      e.record,
      e.kind,
      e.attempt,
      e.hold,
      e.summary,
      e.before,
      e.after,
      e.expires,
    ]);
    return { job, e, revision, modeRevision, source };
  }
  preview(issue: number, policy: FailureReview) {
    try {
      const current = this.current(issue, policy);
      if (!current) return;
      const { source, e: { kind, summary, record } } = current;
      return { source, kind, summary, record };
    } catch {
      return;
    }
  }
  decide(
    user: Principal,
    policy: FailureReview | undefined,
    issue: number,
    revision: number,
    source: string,
    reason: string,
    request: { id: string; intent: string },
  ) {
    const forbidden = !user.grants.includes("view") ||
      !user.grants.includes("decision") || !user.id.trim();
    return this.q.auditedCommand(user.id, "decision", issue, () => {
      if (
        !policy || !reason.trim() ||
        /[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u.test(reason)
      ) return false;
      const active = this.current(issue, policy);
      if (!active || active.source !== source || active.revision !== revision) {
        return false;
      }
      const { job, modeRevision, e } = active;
      const token = "failure/" + digest([e.authority, e.record]);
      if (
        !this.q.resume(issue, token, "verified change: " + e.kind, "blocked", {
          ...job,
          modeRevision,
        })
      ) return false;
      this.db.prepare("INSERT INTO failure_reviews VALUES(?,?,?,?,?,?,?)")
        .run(
          issue,
          revision,
          e.authority,
          e.record,
          source,
          user.id,
          reason.trim(),
        );
      return true;
    }, { ...request, forbidden });
  }
}
