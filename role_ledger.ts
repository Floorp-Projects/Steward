import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "./controls.ts";
import type { Job, Queue } from "./queue.ts";

export const sequence = [
  "triage",
  "investigate",
  "implement",
  "verify",
  "review",
] as const;
export type Role = typeof sequence[number];
export interface Question {
  kind: "specification" | "compatibility" | "retirement" | "downstream";
  options: { proposal: string; impact: string }[];
}
interface Decision {
  id: number;
  actor: string;
  choice: number;
  reason: string;
}
interface Observation {
  role: Role;
  outcome: string;
  decisionId: number | null;
  session: string;
  actor: number;
  receipt: string;
  sha?: string;
  specification?: string;
  implementation?: string;
  question?: Question;
}

// Private evidence references only. Never put service output, prompts or
// human decision text in the public history or the delivery queue.
export class RoleLedger {
  constructor(
    private q: Queue,
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS role_flows(
      issue INTEGER NOT NULL, attempt INTEGER NOT NULL, run TEXT NOT NULL UNIQUE,
      PRIMARY KEY(issue,attempt));
      CREATE TABLE IF NOT EXISTS role_observations(
        issue INTEGER NOT NULL, attempt INTEGER NOT NULL, role TEXT NOT NULL,
        session TEXT NOT NULL, actor INTEGER NOT NULL, receipt TEXT NOT NULL UNIQUE,
        detail TEXT NOT NULL, question TEXT, decision TEXT,
        PRIMARY KEY(issue,attempt,role));
      CREATE UNIQUE INDEX IF NOT EXISTS independent_checks
        ON role_observations(issue,attempt,actor)
        WHERE role IN ('implement','verify','review');
      CREATE INDEX IF NOT EXISTS role_authors
        ON role_observations(actor,json_extract(detail,'$.sha'))
        WHERE role='implement';`);
  }
  active(job: Job) {
    const j = this.q.get(job.issue);
    return j?.stage === "working" && j.attempt === job.attempt && !j.hold &&
      this.q.mode() !== "emergency" && !this.q.stopPlan(job) &&
      !this.q.github.restricted(job.issue);
  }
  // One run per generation, even across connections. A lost owner is
  // recovered by Worker.reconcileOrphan, never by replaying an ACP prompt.
  begin(job: Job, run: string) {
    return this.tx(() =>
      this.active(job) && !!this.db.prepare(
        "INSERT OR IGNORE INTO role_flows VALUES(?,?,?)",
      ).run(job.issue, job.attempt, run).changes
    );
  }
  observations({ issue, attempt }: Pick<Job, "issue" | "attempt">) {
    return this.db.prepare(
      "SELECT detail FROM role_observations WHERE issue=? AND attempt=? ORDER BY rowid",
    ).all(issue, attempt).map((r) =>
      JSON.parse(String(r.detail)) as Observation
    );
  }
  // Reassigning roles on retry cannot make the author of the exact same
  // change an independent verifier or reviewer.
  authored(actor: number, sha: string) {
    return !!this.db.prepare(
      `SELECT 1 FROM role_observations WHERE role='implement'
       AND actor=? AND json_extract(detail,'$.sha')=?`,
    ).get(actor, sha);
  }
  record(job: Job, run: string, proof: Observation) {
    return this.tx(() => {
      const { issue, attempt } = job;
      if (
        !this.active(job) ||
        !this.db.prepare(
          "SELECT 1 FROM role_flows WHERE issue=? AND attempt=? AND run=?",
        ).get(issue, attempt, run)
      ) return false;
      const previous = this.observations(job);
      const sessions = this.db.prepare(
        "SELECT role,session FROM sessions WHERE issue=? AND attempt=?",
      ).all(issue, attempt);
      if (
        sequence[previous.length] !== proof.role ||
        sessions.length !== previous.length + 1 ||
        ![...previous, proof].every((p) =>
          sessions.some((s) => s.role === p.role && s.session === p.session)
        )
      ) return false;
      return !!this.db.prepare(
        `INSERT OR IGNORE INTO role_observations
          (issue,attempt,role,session,actor,receipt,detail,question)
          VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        issue,
        attempt,
        proof.role,
        proof.session,
        proof.actor,
        proof.receipt,
        JSON.stringify(proof),
        proof.question ? JSON.stringify(proof.question) : null,
      ).changes;
    });
  }
  latestQuestion(issue: number) {
    const row = this.db.prepare(
      `SELECT attempt,question,decision FROM role_observations
       WHERE issue=? AND question IS NOT NULL ORDER BY attempt DESC LIMIT 1`,
    ).get(issue);
    if (!row) return null;
    const question = JSON.parse(String(row.question)) as Question;
    return {
      question,
      reason: `knowledge/role/${row.attempt}/${question.kind}`,
      decision: row.decision
        ? JSON.parse(String(row.decision)) as Decision
        : null,
    };
  }
  // The authenticated human choice and requeue commit together. A plain
  // requeue cannot erase an unanswered question, even after owner loss.
  decide(
    principal: Principal,
    job: Pick<Job, "issue" | "attempt">,
    id: number,
    choice: number,
    reason: string,
  ) {
    const { issue, attempt } = job;
    return this.q.auditedCommand(principal.id, "decision", issue, () => {
      const pending = this.latestQuestion(issue);
      if (
        !principal.grants.includes("decision") || !principal.id.trim() ||
        !pending || pending.decision || !Number.isSafeInteger(id) || id < 1 ||
        !Number.isSafeInteger(choice) || !pending.question.options[choice] ||
        !reason.trim() ||
        !this.q.resume(
          issue,
          "knowledge/decision/" + id,
          pending.reason,
          "blocked",
          {
            attempt,
            hold: "spec",
            reason: pending.reason,
          },
        )
      ) return false;
      const decision: Decision = { id, actor: principal.id, choice, reason };
      if (
        this.db.prepare(
          `UPDATE role_observations SET decision=?
           WHERE issue=? AND question IS NOT NULL AND decision IS NULL`,
        ).run(JSON.stringify(decision), issue).changes !== 1
      ) throw Error("Ambiguous role decision");
      return true;
    });
  }
}
