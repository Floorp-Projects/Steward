import { unconfirmedClosures } from "./github_followups.ts";
import { DatabaseSync } from "node:sqlite";
import { LegacyStore } from "./legacy_store.ts";
import { questionText } from "./public_reply.ts";
export type Target = "jira" | "confluence" | "discord" | "github";
export interface Operation {
  id: number;
  issue: number;
  target: Target;
  event: string;
  payload: string;
  tries: number;
  // Local retry budget generation. The external operation key never changes.
  generation: number;
  uncertain: boolean;
}

export type Lookup =
  | { kind: "confirmed"; receipt: string }
  | { kind: "absent" | "unknown" };
export interface AsyncAdapter {
  // Read only. "absent" requires proof that the previous attempt cannot commit.
  lookup(key: string, op: Operation): Lookup | Promise<Lookup>;
  // Atomically apply once. Throw NotSent only for a definitive rejection.
  apply(
    key: string,
    op: Operation,
    recheck?: () => Promise<void>,
  ): string | Promise<string>;
}
export interface Adapter extends AsyncAdapter {
  lookup(key: string, op: Operation): Lookup;
  apply(key: string, op: Operation): string;
}
export class NotSent extends Error {}
// No dispatch was attempted. Restore this try and retire the temporary
// generation so that a concurrent lookup cannot apply to a later attempt.
export class BeforeDispatch extends NotSent {}
type Route = (op: Readonly<Operation>) => AsyncAdapter | undefined;

function operationKey(op: Operation) {
  return "Floorp/" + op.target + "/" + op.issue + "/" + op.id;
}

function streamKey(op: Operation, featurePages: boolean) {
  if (featurePages && op.target === "confluence" && op.event === "knowledge") {
    try {
      const feature = JSON.parse(op.payload)?.feature;
      if (typeof feature === "string" && feature.trim()) {
        return JSON.stringify(["confluence", "knowledge", feature]);
      }
    } catch { /* A malformed reservation stays in its case stream. */ }
  }
  return op.target + "/" + op.issue;
}

// An obsolete post may still need a receipt check. Never retry it.
const pageSize = 32;
const outstanding = `receipt IS NULL AND
 (withdrawn=0 OR (tries>0 AND error IS NOT 'not sent'))`;

function reviewKey(payload: string) {
  try {
    const { job, detail } = JSON.parse(payload);
    if (
      job.stage !== "review" || !Number.isSafeInteger(job.attempt) ||
      job.attempt < 1
    ) return;
    const result = JSON.parse(detail), p = result.evidence?.provenance;
    if (
      result.stage !== "review" || result.mode !== "enforce" ||
      result.sha !== job.sha ||
      result.run !== job.expected ||
      !/^sha256:[a-f0-9]{64}$/.test(p?.context) ||
      !p.review || !p.verification || !p.pr
    ) return;
    return JSON.stringify([
      job.attempt,
      job.sha,
      job.expected,
      p.pr,
      p.context,
      p.verification,
      p.review,
    ]);
  } catch {
    return;
  }
}
// Offline receipt recovery and live delivery must retire the same unsent
// repetitions. Never suppress a later attempt whose outcome is uncertain.
export function repeatedReviews(
  db: DatabaseSync,
  issue: number,
  id: number,
  key: string,
) {
  const later = db.prepare(
    `SELECT id,payload FROM operations WHERE issue=? AND id>?
        AND target='discord' AND event='result' AND withdrawn=0 AND receipt IS NULL
        AND (tries=0 OR error='not sent')`,
  ).all(issue, id);
  return later.filter((row) => reviewKey(String(row.payload)) === key).map(
    (row) => Number(row.id),
  );
}
export { reviewKey };
// A decision made while another SQLite connection was active applies only
// to the exact operation observed. Withdrawal still allows receipt lookup.
const sameReservation =
  "id=? AND tries=? AND generation=? AND issue=? AND target=? AND event=? AND payload=?";
function reservationFields(op: Readonly<Operation>) {
  return [
    op.id,
    op.tries,
    op.generation,
    op.issue,
    op.target,
    op.event,
    op.payload,
  ];
}

export class Outbox {
  constructor(private db: DatabaseSync) {
    // Serialize the column check and migration across simultaneous restarts.
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS operations(
 id INTEGER PRIMARY KEY AUTOINCREMENT,issue INTEGER,target TEXT,event TEXT,payload TEXT,
 tries INTEGER DEFAULT 0,receipt TEXT, error TEXT,generation INTEGER NOT NULL DEFAULT 0,
 withdrawn INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS confirmed_discord_reply ON operations(issue,receipt)
    WHERE target='discord' AND event='reply' AND receipt IS NOT NULL;
 CREATE INDEX IF NOT EXISTS investigation_receipts ON operations(issue,event,id)
    WHERE target='confluence' AND event IN ('baseline','proposal','result') AND receipt IS NOT NULL;
 CREATE INDEX IF NOT EXISTS github_qa_by_issue ON operations(issue,id)
    WHERE target='github' AND event='qa';
 CREATE INDEX IF NOT EXISTS pending ON operations(target,issue,id) WHERE receipt IS NULL;`);
      const columns = db.prepare("PRAGMA table_info(operations)").all();
      if (!columns.some((c) => c.name === "generation")) {
        db.exec(
          "ALTER TABLE operations ADD COLUMN generation INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!columns.some((c) => c.name === "withdrawn")) {
        db.exec(
          "ALTER TABLE operations ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0",
        );
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS delivery_by_target ON operations(target,id) WHERE ${outstanding};
        CREATE INDEX IF NOT EXISTS delivery_by_id ON operations(id) WHERE ${outstanding};`,
      );
      // Recurrence during a close leaves that close in lookup-only mode.
      // If it was never delivered, there is nothing for the Bot to reopen.
      db.exec(`CREATE TRIGGER IF NOT EXISTS cancel_unneeded_reopen
        AFTER UPDATE OF error ON operations
        WHEN NEW.target='github' AND NEW.event='closed' AND NEW.withdrawn=1
          AND NEW.receipt IS NULL AND NEW.error='not sent'
        BEGIN
          UPDATE operations SET withdrawn=1
            WHERE target='github' AND event='reopened' AND issue=NEW.issue
            AND tries=0 AND receipt IS NULL AND json_valid(payload)
            AND json_extract(payload,'$.priorClose')=NEW.id;
        END;`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS retire_state_notice
        AFTER UPDATE OF withdrawn ON operations
        WHEN NEW.target='github' AND NEW.event IN ('closed','reopened')
          AND NEW.withdrawn=1 AND NEW.receipt IS NULL
        BEGIN
          UPDATE operations SET withdrawn=1 WHERE issue=NEW.issue
            AND target='discord' AND event=NEW.event AND payload=NEW.payload AND receipt IS NULL;
        END;`);
      db.exec(
        "CREATE INDEX IF NOT EXISTS discord_results ON operations(issue,id) WHERE target='discord' AND event='result'",
      );
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS discord_reply_source
        ON operations(json_extract(payload,'$.reply.messageId'))
        WHERE target='discord' AND event='reply'`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  reserve(issue: number, event: string, targets: Target[], payload: string) {
    for (const t of targets) {
      if (t === "discord" && event === "result") {
        const key = reviewKey(payload);
        if (
          key && this.db.prepare(`SELECT payload FROM operations WHERE issue=?
          AND target='discord' AND event='result' AND receipt IS NOT NULL`).all(
            issue,
          )
            .some((row) => reviewKey(String(row.payload)) === key)
        ) continue;
      }
      const saved = this.db.prepare(
        "INSERT INTO operations(issue,target,event,payload) VALUES(?,?,?,?)",
      ).run(issue, t, event, payload);
      if (saved.changes !== 1) throw Error("Missing delivery reservation");
    }
  }
  reserveTrackingLink(
    issue: number,
    target: "jira" | "confluence",
    payload: string,
  ) {
    // One operation per direction over the lifetime of this case, even if
    // both receipts arrive concurrently or a worker dies after reservation.
    this.db.prepare(`INSERT INTO operations(issue,target,event,payload)
      SELECT issue,?,'tracking-link',? FROM jobs WHERE issue=? AND hold IS NOT 'security'
      AND NOT EXISTS(SELECT 1 FROM operations WHERE issue=jobs.issue AND target=? AND event='tracking-link')`)
      .run(target, payload, issue, target);
  }
  reserveReply(issue: number, message: string, payload: string) {
    const input = JSON.parse(payload);
    if (input.job?.issue !== issue || input.reply?.messageId !== message) {
      throw Error("Invalid reply reservation");
    }
    this.db.prepare(
      "INSERT OR IGNORE INTO operations(issue,target,event,payload) VALUES(?,'discord','reply',?)",
    ).run(issue, payload);
    const row = this.reservedReply(message);
    if (!row || row.issue !== issue || row.payload !== payload) {
      throw Error("Conflicting reply reservation");
    }
  }
  reservedReply(message: string) {
    return this.db.prepare(
      `SELECT issue,payload FROM operations WHERE target='discord' AND event='reply'
      AND json_extract(payload,'$.reply.messageId')=?`,
    ).get(message);
  }
  withdrawReply(op: Readonly<Operation>) {
    this.db.prepare(
      `UPDATE operations SET withdrawn=1 WHERE id=? AND issue=? AND target='discord'
      AND event='reply' AND generation=? AND tries=? AND receipt IS NULL`,
    ).run(op.id, op.issue, op.generation, op.tries);
  }
  withdrawGitHub(issue: number) {
    this.db.prepare(
      "UPDATE operations SET withdrawn=1 WHERE issue=? AND target='github' AND receipt IS NULL",
    ).run(issue);
  }
  withdrawWork(issue: number) {
    this.db.prepare(
      "UPDATE operations SET withdrawn=1 WHERE issue=? AND target='github' AND event IN ('qa','reporter') AND receipt IS NULL",
    ).run(issue);
  }
  // Called in the same transaction that records recurrence. Only a previous
  // Bot close with an actual or still possible effect can require reopening.
  supersedeClose(issue: number) {
    const row = this.db.prepare(`SELECT id,receipt,tries,error FROM operations
      WHERE target='github' AND issue=? AND event='closed' ORDER BY id DESC LIMIT 1`)
      .get(issue);
    this.db.prepare(
      `UPDATE operations SET withdrawn=1 WHERE issue=? AND event='closed'
        AND target IN ('github','discord') AND receipt IS NULL`,
    ).run(issue);
    if (
      !row ||
      (row.receipt === null && (row.tries === 0 || row.error === "not sent"))
    ) return null;
    return Number(row.id);
  }
  priorClose(issue: number, id: number) {
    return this.db.prepare(`SELECT receipt FROM operations
      WHERE id=? AND issue=? AND target='github' AND event='closed' AND receipt IS NOT NULL`)
      .get(id, issue)?.receipt;
  }
  // Pair by the exact transition snapshot, never merely by the issue's
  // current status. A delayed notification cannot borrow another receipt.
  stateReceipt(op: Readonly<Operation>) {
    const matches = this.db.prepare(
      `SELECT id,receipt FROM operations WHERE target='github'
      AND event=? AND issue=? AND payload=? AND withdrawn=0 AND receipt IS NOT NULL LIMIT 2`,
    )
      .all(op.event, op.issue, op.payload);
    if (matches.length !== 1 || typeof matches[0].receipt !== "string") {
      return null;
    }
    const receipt = JSON.parse(matches[0].receipt);
    return receipt?.id === matches[0].id && receipt.issue === op.issue &&
        receipt.kind === op.event
      ? receipt
      : null;
  }
  withdrawReview(issue: number) {
    this.db.prepare(
      `UPDATE operations SET withdrawn=1 WHERE issue=? AND target='discord'
       AND event='result' AND receipt IS NULL AND json_valid(payload)
       AND json_extract(payload,'$.job.stage')='review'`,
    ).run(issue);
  }
  confirmedDiscordReply(issue: number, receipt: string) {
    const rows = this.db.prepare(
      `SELECT id,issue,target,event,payload,tries,generation FROM operations
      WHERE target='discord' AND event='reply' AND issue=? AND receipt=? AND withdrawn=0 LIMIT 2`,
    ).all(issue, receipt);
    return rows.length === 1
      ? { ...rows[0], uncertain: false } as Operation
      : null;
  }
  confirmedQuestion(issue: number, attempt: number, id: number) {
    const row = this.db.prepare(
      `SELECT payload FROM operations WHERE target='github' AND event='reporter'
       AND id=? AND issue=? AND receipt IS NOT NULL AND withdrawn=0`,
    ).get(id, issue);
    if (!row) return false;
    const job = JSON.parse(String(row.payload)).job;
    return job?.attempt === attempt && job.issue === issue &&
      job.stage === "reporter";
  }
  questionReceipt(issue: number, attempt: number) {
    const rows = this.db.prepare(`SELECT id, receipt FROM operations
      WHERE issue=? AND target='github' AND event='reporter' AND withdrawn=0 AND receipt IS NOT NULL
      AND json_valid(payload) AND json_extract(payload,'$.job.attempt')=? LIMIT 2`)
      .all(issue, attempt);
    if (rows.length !== 1) return null;
    return { id: Number(rows[0].id), receipt: String(rows[0].receipt) };
  }
  // Select before checking withdrawal so a revoked receipt cannot make an
  // older attempt appear to be the latest published investigation.
  latestInvestigationIds(issue: number) {
    return this.db.prepare(`SELECT max(id) AS id FROM operations
      WHERE issue=? AND target='confluence' AND event IN ('baseline','proposal','result')
      AND receipt IS NOT NULL GROUP BY event ORDER BY id`).all(issue).map((r) =>
      Number(r.id)
    );
  }
  receivedInvestigation(
    issue: number,
    id: number,
    receipt: string,
  ): Operation | undefined {
    const op = this.receivedTracking(issue, id, "confluence", receipt);
    return op && ["baseline", "proposal", "result"].includes(op.event)
      ? op
      : undefined;
  }
  receivedTracking(
    issue: number,
    id: number,
    service: "jira" | "confluence",
    receipt: string,
  ): Operation | undefined {
    const row = this.db.prepare(
      `SELECT o.id,o.issue,o.target,o.event,o.payload,o.tries,o.generation
      FROM operations o JOIN jobs j USING(issue)
      WHERE o.id=? AND o.issue=? AND o.target=? AND o.receipt=?
      AND o.event!='knowledge' AND o.withdrawn=0 AND o.tries>0 AND o.error IS NULL
      AND j.hold IS NOT 'security'
      AND NOT EXISTS (SELECT 1 FROM github_intake g WHERE g.issue=o.issue AND g.pending=1)`,
    )
      .get(id, issue, service, receipt);
    if (row) return { ...row, uncertain: false } as unknown as Operation;
  }
  // Do not create a new thread against a delivery registry that has lost
  // the destination of an earlier publication or attempted write.
  nextDiscordOpening(after: number) {
    const row = this.db.prepare(
      `SELECT o.issue FROM operations o JOIN jobs j USING(issue) JOIN github_intake g USING(issue)
      WHERE o.target='discord' AND o.event='opened' AND o.withdrawn=0 AND o.tries=0 AND o.receipt IS NULL
      AND g.tracked=1 AND g.pending=0 AND g.assigned=0 AND g.state='open'
      AND j.hold IS NOT 'security' AND j.stage!='closed' AND o.issue>?
      ORDER BY o.issue LIMIT 1`,
    ).get(after);
    return row ? Number(row.issue) : null;
  }
  pristineDiscordOpening(issue: number, intakeRevision: number) {
    return !!this.db.prepare(
      `SELECT 1 FROM operations WHERE target='discord' AND issue=?
       AND event='opened' AND withdrawn=0 AND tries=0 AND receipt IS NULL
       AND EXISTS(SELECT 1 FROM github_intake g WHERE g.issue=operations.issue AND g.revision=? AND g.pending=0)
       AND NOT EXISTS (SELECT 1 FROM operations WHERE target='discord' AND issue=?
       AND (tries<>0 OR receipt IS NOT NULL OR generation<>0))`,
    ).get(issue, intakeRevision, issue);
  }
  pending(target?: Target): Operation[] {
    return Array.from(this.pendingPages(target)).flat();
  }

  // Freeze the upper bound, not a SQLite read transaction. No iterator or
  // database lock survives an adapter call. Recheck each reservation at claim.
  private *pendingPages(target?: Target) {
    const through = Number(
      this.db.prepare("SELECT max(id) AS id FROM operations").get()?.id,
    );
    if (!through) return;
    const query = this.db.prepare(
      `SELECT * FROM operations WHERE ${outstanding} ${
        target === undefined ? "" : "AND target=?"
      } AND id>? AND id<=? ORDER BY id LIMIT ?`,
    );
    const args = target === undefined ? [] : [target];
    let after = 0;
    while (after < through) {
      const rows = query.all(...args, after, through, pageSize);
      if (!rows.length) return;
      after = Number(rows[rows.length - 1].id);
      yield rows.map((row) => ({
        ...row,
        // Old versions incremented tries before sending and could crash before setting error.
        uncertain: Number(row.tries) > 0 && row.error !== "not sent",
      } as unknown as Operation));
      if (rows.length < pageSize) return;
    }
  }

  async *pendingAsync(target: Target, stopped: () => boolean) {
    for (const page of this.pendingPages(target)) {
      for (const op of page) {
        if (stopped()) return;
        yield op;
      }
      if (page.length === pageSize) await nextTurn();
      if (stopped()) return;
    }
  }
  // Dashboard aggregate only. Never load payloads, receipt keys or error text.
  deliverySummary(target?: Target) {
    return this.db.prepare(
      `SELECT target, COUNT(*) AS pending,
         SUM(CASE WHEN tries>0 AND error IS NOT 'not sent' THEN 1 ELSE 0 END) AS uncertain,
         SUM(CASE WHEN tries>=3 AND error='not sent' THEN 1 ELSE 0 END) AS exhausted
       FROM operations JOIN jobs USING(issue)
       WHERE ${outstanding} AND jobs.hold IS NOT 'security'
       AND NOT EXISTS(SELECT 1 FROM github_intake WHERE github_intake.issue=jobs.issue AND pending=1)
       ${
        target === undefined ? "" : "AND target=?"
      } GROUP BY target ORDER BY target`,
    ).all(...(target === undefined ? [] : [target])).map((row) => ({
      target: String(row.target),
      pending: Number(row.pending),
      uncertain: Number(row.uncertain),
      exhausted: Number(row.exhausted),
    }));
  }
  // Stream only candidate records, not all pending payloads or past receipts.
  *knowledgeHeads() {
    const seen = new Set<string>();
    for (
      const row of this.db.prepare(
        `SELECT id,issue,target,event,payload,tries,generation,error
      FROM operations WHERE target='confluence' AND event='knowledge' AND ${outstanding} ORDER BY id`,
      ).iterate()
    ) {
      const op = {
        ...row,
        uncertain: Number(row.tries) > 0 && row.error !== "not sent",
      } as unknown as Operation;
      const key = streamKey(op, true);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!op.uncertain) yield op;
    }
  }
  *awaitingApproval(service: "jira" | "confluence") {
    for (
      const row of this.db.prepare(
        `SELECT o.id,o.issue,o.target,o.event,o.payload,o.tries,o.generation
       FROM operations o JOIN jobs j ON o.issue=j.issue LEFT JOIN github_intake g ON g.issue=o.issue
       WHERE o.target=? AND ((o.target='confluence' AND o.event IN ('baseline','proposal','result'))
         OR (o.target='jira' AND o.event='priority'))
         AND o.withdrawn=0 AND o.receipt IS NULL AND (o.tries=0 OR o.error='not sent')
         AND j.hold IS NOT 'security' AND g.pending IS NOT 1`,
      ).iterate(service)
    ) {
      yield { ...row, uncertain: false } as unknown as Readonly<Operation>;
    }
  }
  retry(id: number) {
    return this.db.prepare(
      `UPDATE operations SET tries=0,error=NULL,generation=generation+1
       WHERE id=? AND receipt IS NULL AND withdrawn=0 AND tries>=3 AND error='not sent'`,
    ).run(id).changes;
  }
  private received(op: Operation, receipt: string) {
    if (!receipt.trim()) return false;
    const key = op.target === "discord" && op.event === "result" &&
      reviewKey(op.payload);
    if (key) this.db.exec("SAVEPOINT confirm_review");
    try {
      const saved = !!this.db.prepare(
        `UPDATE operations SET receipt=?,error=NULL
       WHERE ${sameReservation} AND receipt IS NULL`,
      ).run(receipt, ...reservationFields(op)).changes;
      if (saved && key) {
        for (const id of repeatedReviews(this.db, op.issue, op.id, key)) {
          this.db.prepare("UPDATE operations SET withdrawn=1 WHERE id=?").run(
            id,
          );
        }
      }
      return saved;
    } catch (error) {
      if (key) this.db.exec("ROLLBACK TO confirm_review");
      throw error;
    } finally {
      if (key) this.db.exec("RELEASE confirm_review");
    }
  }
  private rejected(op: Operation) {
    this.db.prepare(
      `UPDATE operations SET error='not sent'
       WHERE ${sameReservation} AND receipt IS NULL`,
    ).run(...reservationFields(op));
  }
  private prepare(op: Operation) {
    if (op.uncertain) {
      // Another connection may have reconciled this row while an earlier call was pending.
      const current = this.db.prepare(
        `SELECT 1 FROM operations WHERE ${sameReservation}
         AND receipt IS NULL AND error IS NOT 'not sent'
         AND (SELECT mode FROM settings)!='emergency'`,
      ).get(...reservationFields(op));
      return current ? op : null;
    }
    // Persist uncertainty before crossing the boundary. Only one connection can claim this try.
    const claimed = this.db.prepare(
      `UPDATE operations SET tries=tries+1,error='delivery uncertain'
       WHERE ${sameReservation} AND tries<3 AND receipt IS NULL AND withdrawn=0
       AND NOT EXISTS(SELECT 1 FROM github_intake WHERE github_intake.issue=operations.issue AND pending=1)
       AND (target!='github' OR NOT EXISTS(
         SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=operations.issue))
       AND (tries=0 OR error='not sent')
       AND (SELECT mode FROM settings)!='emergency'`,
    ).run(...reservationFields(op)).changes;
    return claimed ? { ...op, tries: op.tries + 1, uncertain: true } : null;
  }
  // Recheck immediately before an adapter initiates a write after async reads.
  // An intervening stop and restart also invalidates the original permission.
  canDispatch(op: Readonly<Operation>, modeRevision: number) {
    return op.uncertain && !!this.db.prepare(`
      SELECT 1 FROM operations o JOIN jobs j USING(issue)
      LEFT JOIN github_intake g USING(issue)
      WHERE o.id=? AND o.issue=? AND o.target=? AND o.event=? AND o.payload=?
        AND o.tries=? AND o.tries>0 AND o.generation=? AND o.withdrawn=0
        AND o.receipt IS NULL AND o.error='delivery uncertain'
        AND j.hold IS NOT 'security' AND g.pending IS NOT 1
        AND (o.target!='github' OR NOT EXISTS(
          SELECT 1 FROM (${unconfirmedClosures}) u WHERE u.issue=o.issue))
        AND (SELECT mode FROM settings)!='emergency'
        AND (SELECT revision FROM mode_revision WHERE id=1)=?
    `).get(
      op.id,
      op.issue,
      op.target,
      op.event,
      op.payload,
      op.tries,
      op.generation,
      modeRevision,
    );
  }
  // Both drivers use the same ordered pass. Each statement finishes before
  // yielding to the adapter. An unresolved row blocks only its service and issue.
  private *deliveries(
    page: Operation[],
    blocked: Set<string>,
    route?: Route,
    featurePages = false,
    stopped?: () => boolean,
  ) {
    for (const candidate of page) {
      const stream = streamKey(candidate, featurePages);
      if (blocked.has(stream)) continue;
      if (
        this.db.prepare("SELECT mode FROM settings").get()?.mode === "emergency"
      ) break;
      blocked.add(stream);
      const adapter = route?.({ ...candidate });
      if (stopped?.()) return;
      if (route && !adapter) continue;
      const op = this.prepare(candidate);
      if (!op) continue;
      const lookup = candidate.uncertain;
      yield {
        adapter,
        method: lookup ? "lookup" : "apply",
        key: operationKey(op),
        op: { ...op },
        complete: (result: Lookup | string) => {
          if (lookup) {
            if (typeof result === "string") return;
            // Confirmed absence only enables a subsequent delivery pass.
            if (result.kind === "absent") this.rejected(op);
            if (result.kind !== "confirmed") return;
            result = result.receipt;
          }
          if (typeof result === "string" && this.received(op, result)) {
            blocked.delete(stream);
          }
        },
        failed: (error: unknown) => {
          // A failed lookup is never evidence of non-delivery.
          if (!lookup && error instanceof BeforeDispatch) {
            this.db.prepare(
              `UPDATE operations SET tries=tries-1,generation=generation+1,
              error=CASE WHEN tries=1 THEN NULL ELSE 'not sent' END
              WHERE ${sameReservation} AND receipt IS NULL
              AND error='delivery uncertain'`,
            ).run(...reservationFields(op));
          } else if (!lookup && error instanceof NotSent) this.rejected(op);
        },
      } as const;
    }
  }
  drain(adapter: Adapter) {
    const blocked = new Set<string>();
    for (const page of this.pendingPages()) {
      if (
        this.db.prepare("SELECT mode FROM settings").get()?.mode === "emergency"
      ) return;
      for (const call of this.deliveries(page, blocked)) {
        try {
          call.complete(adapter[call.method](call.key, call.op));
        } catch (error) {
          call.failed(error);
        }
      }
    }
  }
  drainAsync(adapter: AsyncAdapter) {
    return this.drainRoutes(() => adapter);
  }
  async drainRoutes(
    route: Route,
    featurePages = false,
    target?: Target,
    stopped?: () => boolean,
  ) {
    const blocked = new Set<string>();
    for (const page of this.pendingPages(target)) {
      if (stopped?.()) return;
      for (
        const call of this.deliveries(
          page,
          blocked,
          route,
          featurePages,
          stopped,
        )
      ) {
        try {
          const result = await call.adapter![call.method](call.key, call.op);
          if (!this.db.isOpen) return;
          call.complete(result);
        } catch (error) {
          if (!this.db.isOpen) return;
          call.failed(error);
        }
      }
      if (page.length === pageSize) await nextTurn();
      if (
        !this.db.isOpen || stopped?.() ||
        this.db.prepare("SELECT mode FROM settings").get()?.mode === "emergency"
      ) return;
    }
  }
}

function nextTurn() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// Separate database models a remote service, including a lost response after commit.
export class MockServices implements Adapter {
  private db: DatabaseSync;
  readonly threads: LegacyStore;
  loseReply?: Target;
  loseReceipt?: Target;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS effects(id INTEGER PRIMARY KEY, key TEXT UNIQUE,ref TEXT,event TEXT,body TEXT);
 CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY,ref TEXT,event TEXT,body TEXT);`,
    );
    this.threads = new LegacyStore(this.db);
  }
  importThread(issue: number, thread: string, report: string, request: string) {
    if (
      !thread.trim() || !report.trim() || !request.trim() ||
      this.db.prepare("SELECT 1 FROM objects WHERE ref=?").get(
        "discord/" + issue,
      )
    ) return false;
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO legacy SELECT ?,?,?,?,'legacy'
       WHERE NOT EXISTS(SELECT 1 FROM inherited WHERE ref IN (?,?))`,
    ).run(issue, thread, report, request, report, request).changes;
  }
  switchOwner(issue: number, from: "legacy" | "steward", generation?: number) {
    return this.threads.switchOwner(issue, from, generation);
  }
  objects() {
    return this.db.prepare("SELECT * FROM objects").all();
  }
  receipts() {
    return this.db.prepare("SELECT * FROM receipts").all();
  }
  close() {
    this.db.close();
  }
  effects() {
    return this.db.prepare("SELECT * FROM effects ORDER BY id").all();
  }
  private describe(op: Operation) {
    const legacy = op.target === "discord"
      ? this.db.prepare("SELECT * FROM legacy WHERE issue=?").get(op.issue)
      : null;
    const ref = legacy
      ? "discord/thread/" + legacy.thread
      : op.target === "confluence" && op.event === "knowledge"
      ? "confluence/knowledge/" + op.issue + "/" + op.id
      : op.target + "/" + op.issue;
    if (
      op.target === "github" &&
      !["qa", "reporter", "closed", "reopened"].includes(op.event)
    ) throw Error("Unsupported operation");
    const payload = op.target === "github" ? JSON.parse(op.payload) : null;
    // Historical Close operations used a raw SHA. Keep their exact receipt body.
    const message = payload && op.event === "reporter"
      ? questionText(payload.job.reason)
      : payload && op.event === "closed" && payload.detail.startsWith("{")
      ? JSON.parse(payload.detail).message
      : null;
    const body = message
      ? JSON.stringify({
        bot: "Steward",
        action: op.event === "closed" ? "close" : "question",
        issue: op.issue,
        message,
      })
      : op.target === "github"
      ? JSON.stringify({
        bot: "Steward",
        action: ({
          qa: "upsert-pr",
          reporter: "question",
          closed: "close",
          reopened: "reopen",
        } as Record<string, string>)[op.event],
        links: ["jira/" + op.issue, "confluence/" + op.issue],
        event: op.event,
        issue: op.issue,
        branch: "steward/" + op.issue,
        sha: payload.job.sha,
        summary: op.event === "qa" ? payload.summary : undefined,
      })
      : op.payload;
    return { ref, body, owned: !legacy || legacy.owner === "steward" };
  }
  lookup(key: string, op: Operation): Lookup {
    const { ref, body } = this.describe(op);
    const row = this.db.prepare(
      "SELECT 1 FROM receipts WHERE key=? AND ref=? AND event=? AND body=?",
    ).get(key, ref, op.event, body);
    return row && key === operationKey(op)
      ? { kind: "confirmed", receipt: ref }
      : { kind: "unknown" };
  }
  // Simulate an independent observation of the exact external message.
  // A missing receipt or matching thread alone is never sufficient evidence.
  confirm(op: Operation, effectId: number) {
    const { ref, body } = this.describe(op);
    return !!this.db.prepare(
      `INSERT OR IGNORE INTO receipts(key,ref,event,body)
       SELECT key,ref,event,body FROM effects
       WHERE id=? AND key=? AND ref=? AND event=? AND body=?`,
    ).run(effectId, operationKey(op), ref, op.event, body).changes;
  }
  apply(key: string, op: Operation) {
    if (key !== operationKey(op)) throw Error("Operation key mismatch");
    this.db.exec("BEGIN IMMEDIATE");
    let ref: string;
    const missing = this.loseReceipt === op.target;
    try {
      const message = this.describe(op);
      ref = message.ref;
      if (this.lookup(key, op).kind === "confirmed") {
        this.db.exec("COMMIT");
        return ref;
      }
      if (
        this.db.prepare(
          "SELECT 1 FROM effects WHERE key=? UNION ALL SELECT 1 FROM receipts WHERE key=?",
        ).get(key, key)
      ) {
        throw Error("Unresolved prior delivery");
      }
      if (!message.owned) throw new NotSent("Legacy owner");
      this.db.prepare("INSERT INTO effects(key,ref,event,body) VALUES(?,?,?,?)")
        .run(
          key,
          ref,
          op.event,
          message.body,
        );
      this.db.prepare("INSERT OR REPLACE INTO objects VALUES(?,?)").run(
        ref,
        message.body,
      );
      if (!missing) {
        this.db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(
          key,
          ref,
          op.event,
          message.body,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (missing) {
      this.loseReceipt = undefined;
      throw Error("lost receipt");
    }
    if (this.loseReply === op.target) {
      this.loseReply = undefined;
      throw Error("lost response");
    }
    return ref;
  }
}
