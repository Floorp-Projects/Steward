import { parseUniqueJson } from "./unique_json.ts";
import type { Followup } from "./github_followups.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Operation } from "./outbox.ts";
import type { TransitionIntent } from "./github_transitions.ts";
import { REPO } from "./queue.ts";

type Echo = {
  followup?: Followup & { closedAt: string };
  issue: number;
  action: "closed" | "reopened";
  revision: number;
  noticeAt: string;
  eventAt: string;
  botId: number;
  event: number;
  operation: number;
  updatedAt: string;
};

// An operation may lose its approval immediately after dispatch. Keep the
// exact public request for lookup, never for issuing a new mutation.
export class TransitionStore {
  constructor(private db: DatabaseSync, private tx: <T>(fn: () => T) => T) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_state_writes(
      operation INTEGER PRIMARY KEY, generation INTEGER, tries INTEGER, intent TEXT);
      CREATE TABLE IF NOT EXISTS github_own_events(
      issue INTEGER PRIMARY KEY, revision INTEGER, bot INTEGER, event INTEGER);`);
  }
  save(
    op: Readonly<Operation>,
    intent: TransitionIntent,
    current: () => boolean,
  ) {
    return this.tx(() =>
      current() && !!this.db.prepare(`INSERT OR REPLACE INTO github_state_writes
      SELECT id,generation,tries,? FROM operations WHERE id=? AND generation=? AND tries=?
      AND target='github' AND event=? AND issue=? AND payload=? AND withdrawn=0
      AND receipt IS NULL AND error='delivery uncertain'`)
        .run(
          JSON.stringify(intent),
          op.id,
          op.generation,
          op.tries,
          op.event,
          op.issue,
          op.payload,
        ).changes
    );
  }
  saved(op: Readonly<Operation>): TransitionIntent | undefined {
    const row = this.db.prepare(
      `SELECT intent FROM github_state_writes w JOIN operations o ON o.id=w.operation
      WHERE w.operation=? AND w.generation=? AND w.tries=? AND o.issue=? AND o.payload=?
      AND o.target='github' AND o.event=?`,
    ).get(op.id, op.generation, op.tries, op.issue, op.payload, op.event);
    if (row) {
      return parseUniqueJson(new TextEncoder().encode(String(row.intent)));
    }
  }
  // Only bind an isolated signed notification. A pending edit or assignment
  // must go through intake review before any ownership inference.
  observe(issue: number, revision: number, bot: number) {
    this.db.prepare(
      "INSERT OR REPLACE INTO github_own_events VALUES(?,?,?,NULL)",
    ).run(issue, revision, bot);
  }
  // Include echoes still waiting for a write receipt. They remain pending
  // and are revisited after wraparound without blocking later issues.
  nextNotice(after: number, botId: number) {
    const row = this.db.prepare(`SELECT g.issue FROM github_intake g
      JOIN github_own_events n USING(issue,revision)
      WHERE g.issue>? AND n.bot=? AND n.event IS NULL AND g.pending=1
        AND g.tracked=1 AND g.assigned=0 AND g.action IN ('closed','reopened')
      ORDER BY g.issue LIMIT 1`).get(after, botId);
    return row ? Number(row.issue) : null;
  }
  // Re-read the same candidate at acceptance under the ledger write lock.
  // An unresolved prior reopen must not be released using a later comment.
  private afterClose(issue: number, revision: number) {
    return this.db.prepare(
      `SELECT f.issue,f.comment,f.reporter,f.created,f.updated,
      f.seen,f.version,f.intake,c.closed_at AS closedAt FROM github_followups f
      JOIN github_followup_closures c USING(issue,intake)
      JOIN jobs j USING(issue) WHERE f.issue=? AND f.intake=? AND j.stage='closed'
      AND j.hold IS NULL AND f.deleted=0 AND f.eligible=1 AND f.created>=c.closed_at
      ORDER BY f.seen DESC,f.updated DESC,f.comment DESC LIMIT 1`,
    ).get(issue, revision) as Echo["followup"];
  }
  pending(issue: number): Echo | undefined {
    const row = this.db.prepare(
      `SELECT g.issue,g.action,g.revision,g.updatedAt noticeAt,n.bot botId,
      o.id operation,o.receipt,c.closed_at FROM github_intake g JOIN github_own_events n USING(issue,revision)
      LEFT JOIN github_followup_closures c ON c.issue=g.issue AND c.intake=g.revision
      JOIN operations o ON o.id=(SELECT max(id) FROM operations WHERE target='github'
        AND issue=g.issue AND event=g.action)
      WHERE g.issue=? AND g.pending=1 AND g.assigned=0 AND g.tracked=1 AND n.event IS NULL AND
        ((g.action='closed' AND g.state='closed') OR (g.action='reopened' AND g.state='open'))`,
    ).get(issue);
    if (!row || typeof row.receipt !== "string") return;
    try {
      const r = JSON.parse(row.receipt);
      const eventAt = r?.eventAt === undefined ? r?.updatedAt : r.eventAt;
      if (
        r?.kind !== row.action || r.id !== row.operation || r.repo !== REPO ||
        r.issue !== issue ||
        r.botId !== row.botId || !Number.isSafeInteger(r.event) ||
        r.event <= 0 ||
        typeof r.updatedAt !== "string" || String(row.noticeAt) > r.updatedAt ||
        typeof eventAt !== "string" || eventAt > r.updatedAt ||
        eventAt > String(row.noticeAt) ||
        (row.action === "closed" && row.closed_at !== null &&
          row.closed_at !== eventAt)
      ) return;
      const { issue: n, action, revision, noticeAt, botId, operation } = row;
      return {
        issue: n,
        action,
        revision,
        noticeAt,
        eventAt,
        botId,
        operation,
        followup: action === "closed"
          ? this.afterClose(issue, Number(revision))
          : undefined,
        event: r.event,
        updatedAt: r.updatedAt,
      } as Echo;
    } catch {
      return;
    }
  }
  accept(expected: Echo, modeRevision: number) {
    return this.tx(() => {
      const current = this.pending(expected.issue);
      if (
        !current || JSON.stringify(expected) !== JSON.stringify(current) ||
        !this.db.prepare(`SELECT 1 FROM mode_revision WHERE id=1 AND revision=?
         AND (SELECT mode FROM settings)!='emergency'`).get(modeRevision)
      ) return false;
      const { issue, revision, action, event, updatedAt } = current;
      const job = this.db.prepare("SELECT stage,hold FROM jobs WHERE issue=?")
        .get(issue);
      if (!job) return false;
      const suspended = job.stage === "blocked" &&
        job.hold === "github-check" &&
        !this.db.prepare("SELECT 1 FROM github_waits WHERE issue=?").get(issue);
      if (action === "closed") {
        if (
          !(job.stage === "closed" && !job.hold) && !(suspended &&
            this.db.prepare(
              `SELECT 1 FROM operations WHERE issue=? AND target='github'
          AND event='reopened' AND withdrawn=0 AND json_extract(payload,'$.priorClose')=?`,
            )
              .get(issue, current.operation))
        ) return false;
      } else if (!suspended) return false;
      if (suspended) {
        this.db.prepare(
          "UPDATE jobs SET stage='queued',hold=NULL,reason=NULL WHERE issue=?",
        ).run(issue);
      }
      this.db.prepare(
        "UPDATE github_intake SET pending=0,updatedAt=? WHERE issue=?",
      ).run(updatedAt, issue);
      this.db.prepare(
        "UPDATE github_own_events SET event=? WHERE issue=? AND revision=?",
      ).run(event, issue, revision);
      this.db.prepare("INSERT OR REPLACE INTO github_transitions VALUES(?,?,?)")
        .run(
          issue,
          action === "closed" ? "closed" : "confirmed-open",
          updatedAt,
        );
      this.db.prepare(
        "INSERT INTO audit(actor,action,before,after,allowed) VALUES(?,?,?,?,1)",
      )
        .run(
          "github/receipt",
          "state-confirmed",
          JSON.stringify({ issue, revision }),
          JSON.stringify({ issue, event, action }),
        );
      return true;
    });
  }
  ownedClose(issue: number) {
    const row = this.db.prepare(`SELECT g.updatedAt,n.event FROM github_intake g
      JOIN github_own_events n USING(issue,revision) WHERE issue=? AND g.pending=0
      AND g.assigned=0 AND g.state='closed' AND n.event IS NOT NULL`).get(
      issue,
    );
    return row &&
      { updatedAt: String(row.updatedAt), event: Number(row.event) };
  }
}
