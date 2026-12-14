import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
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
  reuse?: import("./knowledge_reuse.ts").ReuseReference;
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
      DROP INDEX IF EXISTS independent_checks;
      CREATE TABLE IF NOT EXISTS role_decisions(
        id INTEGER PRIMARY KEY, issue INTEGER NOT NULL, attempt INTEGER NOT NULL,
        source TEXT NOT NULL, decision TEXT NOT NULL,
        UNIQUE(issue,attempt,source));
      CREATE INDEX IF NOT EXISTS feature_decisions ON knowledge(feature,id)
        WHERE status IN ('approved','obsolete','conflict');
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
  // A later hidden decision must not silently resurrect the last visible one.
  private origin(id: number) {
    const entries = this.db.prepare(
      `SELECT id FROM operations WHERE target='confluence' AND event='knowledge'
       AND json_valid(payload) AND json_extract(payload,'$.knowledgeId')=? LIMIT 2`,
    ).all(id);
    if (entries.length !== 1) return;
    const source = this.q.knowledgeSource(Number(entries[0].id));
    if (!source || source.withdrawn !== 0) return;
    return source.op.issue;
  }
  reusable(id: number) {
    if (!this.origin(id)) return;
    return this.db.prepare(
      `SELECT k.issue,k.feature,k.source,k.summary FROM knowledge k
      JOIN jobs j ON j.issue=k.issue LEFT JOIN github_intake g ON g.issue=k.issue
      WHERE k.id=? AND k.status='approved' AND j.hold IS NOT 'security' AND g.pending IS NOT 1
      AND NOT EXISTS (SELECT 1 FROM knowledge newer WHERE newer.feature=k.feature
        AND newer.id>k.id AND newer.status IN ('approved','obsolete','conflict'))`,
    )
      .get(id);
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
      const reuse = previous.find((p) => p.role === "investigate")?.reuse ??
        proof.reuse;
      if (
        proof.outcome !== "conflict" && reuse &&
        (reuse.expires <= Date.now() ||
          this.reusable(reuse.note)?.issue !== reuse.originIssue)
      ) return false;
      const prior = this.latestQuestion(issue);
      const sessions = this.db.prepare(
        "SELECT role,session FROM sessions WHERE issue=? AND attempt=?",
      ).all(issue, attempt);
      if (
        sequence[previous.length] !== proof.role ||
        (prior && !prior.decision) ||
        proof.decisionId !== (prior?.decision?.id ?? null) ||
        ((proof.role === "verify" || proof.role === "review") &&
          previous.some((p) =>
            p.role === "implement" && p.actor === proof.actor
          )) ||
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
        JSON.stringify(
          proof.question
            ? { ...proof, source: this.source(issue, attempt, reuse) }
            : proof,
        ),
        proof.question ? JSON.stringify(proof.question) : null,
      ).changes;
    });
  }
  // A rank change does not change the question. Classification, a human
  // close/reopen, or a change to the specification can invalidate a choice.
  private source(issue: number, attempt: number, reuse?: Observation["reuse"]) {
    const row = this.db.prepare(`SELECT
      (SELECT revision FROM github_intake WHERE issue=?) AS intake,
      (SELECT revision FROM human_state WHERE issue=?) AS human,
      (SELECT max(id) FROM knowledge WHERE issue=?
       AND status IN ('approved','conflict','obsolete')) AS spec`)
      .get(issue, issue, issue)!;
    const base = [
      issue,
      attempt,
      row.intake ?? 0,
      row.human ?? 0,
      row.spec ?? 0,
    ]
      .join("/");
    if (!reuse) {
      // Older single-use investigations did not always persist the grant
      // on a question. Never treat those as an unassisted decision.
      const restricted = this.db.prepare(`SELECT 1 FROM role_observations r
        JOIN single_use_sessions s USING(session)
        WHERE r.issue=? AND r.attempt=? AND r.role='investigate'`).get(
        issue,
        attempt,
      );
      return restricted ? null : base;
    }
    // A shared specification can change without any event on the target.
    // Never expose its source issue, text, note or editor in the form.
    if (
      !Number.isSafeInteger(reuse.originIssue) ||
      this.origin(reuse.note) !== reuse.originIssue
    ) return null;
    const dependency = this.db.prepare(
      `SELECT k.issue,k.feature,k.source,k.summary,
      g.revision AS intake,h.revision AS human,
      (SELECT max(id) FROM knowledge n WHERE n.feature=k.feature
       AND n.status IN ('approved','obsolete','conflict')) AS latest
      FROM knowledge k JOIN jobs j ON j.issue=k.issue
      LEFT JOIN github_intake g ON g.issue=k.issue LEFT JOIN human_state h ON h.issue=k.issue
      WHERE k.id=? AND k.issue=? AND k.status='approved'
      AND j.hold IS NOT 'security' AND g.pending IS NOT 1`,
    ).get(reuse.note, reuse.originIssue);
    if (!dependency) return null;
    return base + "/k" +
      createHash("sha256").update(JSON.stringify([reuse.digest, dependency]))
        .digest("hex");
  }
  latestQuestion(issue: number) {
    const row = this.db.prepare(
      `SELECT attempt,question,detail,json_extract(detail,'$.source') AS source FROM role_observations
       WHERE issue=? AND question IS NOT NULL ORDER BY attempt DESC LIMIT 1`,
    ).get(issue);
    if (!row) return null;
    const question = JSON.parse(String(row.question)) as Question;
    const attempt = Number(row.attempt);
    const source = this.source(
      issue,
      attempt,
      JSON.parse(String(row.detail)).reuse,
    );
    const decision = source &&
      this.db.prepare(`SELECT decision FROM role_decisions
      WHERE issue=? AND attempt=? AND source=?`).get(issue, attempt, source);
    return {
      question,
      attempt,
      source: source ?? "",
      // Historical rows without a source are retained but cannot silently
      // authorize work against today's Issue and specification.
      needsReconfirmation: !decision && row.source !== source,
      reason: `knowledge/role/${row.attempt}/${question.kind}`,
      decision: decision
        ? JSON.parse(String(decision.decision)) as Decision
        : null,
    };
  }
  pendingChoice(issue: number) {
    const job = this.q.get(issue);
    if (
      job?.stage !== "blocked" || job.hold !== "spec" ||
      this.q.github.restricted(issue)
    ) return;
    const pending = this.latestQuestion(issue);
    if (!pending?.source || pending.decision || pending.reason !== job.reason) {
      return;
    }
    const { source, needsReconfirmation, question } = pending;
    return {
      source,
      needsReconfirmation,
      kind: question.kind,
      options: question.options.map(({ proposal, impact }) => ({
        proposal,
        impact,
      })),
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
    reviewedSource?: string,
    dashboard?: { id: string; intent: string; revision: number },
  ) {
    const { issue, attempt } = job;
    return this.q.auditedCommand(
      principal.id,
      "decision",
      issue,
      () => {
        const pending = this.latestQuestion(issue);
        if (
          (dashboard &&
            (this.q.revision(issue) !== dashboard.revision || !reviewedSource ||
              !principal.grants.includes("view"))) ||
          !principal.grants.includes("decision") || !principal.id.trim() ||
          !pending?.source || pending.decision || !Number.isSafeInteger(id) ||
          id < 1 ||
          ((pending.needsReconfirmation || reviewedSource !== undefined) &&
            reviewedSource !== pending.source) ||
          this.db.prepare("SELECT 1 FROM signals WHERE token=?")
            .get("knowledge/decision/" + id) ||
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
            "INSERT INTO role_decisions VALUES(?,?,?,?,?)",
          ).run(
            id,
            issue,
            pending.attempt,
            pending.source,
            JSON.stringify(decision),
          ).changes !== 1
        ) throw Error("Ambiguous role decision");
        return true;
      },
      dashboard &&
        {
          id: dashboard.id,
          intent: dashboard.intent,
          forbidden: !principal.grants.includes("view") ||
            !principal.grants.includes("decision"),
        },
    );
  }
}
