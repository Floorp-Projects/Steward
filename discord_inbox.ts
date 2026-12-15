import { DiscordRetryWindow } from "./discord_retry_window.ts";
import { reserveReceiver } from "./discord_receiver.ts";
import { replyBinding } from "./discord_reply_evidence.ts";
import {
  commandReceipt,
  recoverCommandDecisions,
} from "./discord_command_receipts.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  DiscordDeliveryStore,
  type DiscordTarget,
} from "./discord_delivery_store.ts";
import type { Queue } from "./queue.ts";

export type Envelope = {
  accountId: string;
  guildId: string;
  channelId: string;
  messageId: string;
  generation: number;
};
type Outcome = "accepted" | "status" | "denied" | "clarify" | "unconfirmed";

const ownsIssue = `EXISTS (
        SELECT 1 FROM legacy l JOIN handoffs h USING(issue)
        WHERE l.issue=discord_incoming.issue AND l.owner='steward'
          AND h.generation=discord_incoming.generation)`;

// Share the Discord migration database, not a second copy of its ownership.
// IDs and pending template replies only. No incoming text, URLs, file names or files.
export class DiscordInbox {
  readonly retries: DiscordRetryWindow;
  readonly delivery: DiscordDeliveryStore;
  constructor(private db: DatabaseSync) {
    this.retries = new DiscordRetryWindow(db);
    this.delivery = new DiscordDeliveryStore(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS discord_incoming(
        message TEXT PRIMARY KEY, account TEXT NOT NULL,guild TEXT NOT NULL,
        channel TEXT NOT NULL,generation INTEGER NOT NULL, issue INTEGER,
        outcome TEXT NOT NULL,attachments TEXT,reply_binding TEXT
      );
      CREATE TABLE IF NOT EXISTS discord_attempts(message TEXT PRIMARY KEY,attempt TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS discord_reply_queue(
        message TEXT PRIMARY KEY,issue INTEGER NOT NULL,payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS discord_staged_issue ON discord_reply_queue(issue);
      CREATE TABLE IF NOT EXISTS discord_staged_cursor(
        id INTEGER PRIMARY KEY CHECK(id=1),position INTEGER NOT NULL);
      INSERT OR IGNORE INTO discord_staged_cursor VALUES(1,0);
      CREATE INDEX IF NOT EXISTS discord_unresolved ON discord_incoming(outcome)
        WHERE outcome IN ('checking','applying','unconfirmed');
      CREATE INDEX IF NOT EXISTS discord_applying ON discord_incoming(issue)
        WHERE outcome='applying';
      CREATE TRIGGER IF NOT EXISTS discord_command_busy BEFORE UPDATE OF owner ON legacy
      WHEN NEW.owner<>OLD.owner AND EXISTS(
        SELECT 1 FROM discord_incoming WHERE issue=OLD.issue AND outcome='applying')
      BEGIN SELECT RAISE(IGNORE); END;
      CREATE INDEX IF NOT EXISTS discord_questions ON discord_incoming(issue,generation)
        WHERE outcome='clarify';
    `);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !db.prepare("PRAGMA table_info(discord_incoming)").all().some((r) =>
          r.name === "reply_binding"
        )
      ) {
        db.exec("ALTER TABLE discord_incoming ADD COLUMN reply_binding TEXT");
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS discord_active_reply ON discord_incoming(message) WHERE outcome IN ('status','clarify') AND reply_binding IS NOT 'none'",
      );
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  }
  reserveReceiver() {
    return reserveReceiver(this.db);
  }
  matches(t: DiscordTarget) {
    return this.delivery.matches(t, true);
  }
  claim(n: Envelope, issue?: number) {
    return !!this.db.prepare(`
      INSERT OR IGNORE INTO discord_incoming(message,account,guild,channel,generation,issue,outcome)
      VALUES(?,?,?,?,?,?,'checking')
    `).run(
      n.messageId,
      n.accountId,
      n.guildId,
      n.channelId,
      n.generation,
      issue ?? null,
    ).changes;
  }
  // Edits and deletions never create a command or undo an accepted operation.
  withdraw(n: Envelope) {
    this.db.prepare(
      `INSERT INTO discord_incoming(message,account,guild,channel,generation,outcome)
      VALUES(?,?,?,?,?,'withdrawn')
      ON CONFLICT(message) DO UPDATE SET outcome='withdrawn',attachments=NULL
      WHERE account=excluded.account AND guild=excluded.guild AND channel=excluded.channel
        AND outcome IN ('checking','clarify','status','unconfirmed')
    `,
    ).run(n.messageId, n.accountId, n.guildId, n.channelId, n.generation);
  }
  // A crash during verification or a command never permits automatic replay.
  // This is an internal reconciliation result, never an instruction to retry.
  outcome(n: Envelope): Outcome | "withdrawn" | "reviewed" | undefined {
    const row = this.db.prepare(`SELECT outcome FROM discord_incoming
      WHERE message=? AND account=? AND guild=? AND channel=? AND generation=?`)
      .get(n.messageId, n.accountId, n.guildId, n.channelId, n.generation);
    if (!row) return;
    switch (row.outcome) {
      case "accepted":
      case "status":
      case "clarify":
      case "denied":
      case "withdrawn":
      case "reviewed":
        return row.outcome;
      default:
        return "unconfirmed";
    }
  }
  // The owner check and the durable applying marker must share a write lock.
  // An interrupted command stays fenced until its process has stopped and
  // its outcome has been reconciled. The emergency room has no issue.
  begin(n: Envelope) {
    return !!this.db.prepare(`UPDATE discord_incoming SET outcome='applying'
      WHERE message=? AND account=? AND guild=? AND channel=? AND generation=? AND outcome='checking'
      AND (issue IS NULL OR ${ownsIssue})`)
      .run(n.messageId, n.accountId, n.guildId, n.channelId, n.generation)
      .changes;
  }
  startCommand(n: Envelope, issue?: number) {
    const attempt = crypto.randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.begin(n) ||
        !this.db.prepare(`INSERT INTO discord_attempts(message,attempt)
        SELECT message,? FROM discord_incoming WHERE message=? AND issue IS ?`)
          .run(attempt, n.messageId, issue ?? null).changes
      ) return;
      this.db.exec("COMMIT");
      return commandReceipt(n, issue ?? null, attempt);
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  // Offline recovery only. The receiver must have exited. Never infer the
  // absence of a command from a missing receipt or the current queue state.
  recoverDecisions(q: Queue) {
    return recoverCommandDecisions(
      this.db,
      (receipt) => q.discordDecision(receipt),
    );
  }
  finish(
    n: Envelope,
    result: Outcome,
    attachments: string[] = [],
    reply?: { issue: number; payload: string },
  ) {
    if (reply) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (
          (result !== "status" && result !== "clarify") ||
          !this.recordOutcome(
            n,
            result,
            attachments,
            replyBinding(reply.payload),
          )
        ) return false;
        const staged = this.db.prepare(
          `INSERT INTO discord_reply_queue(message,issue,payload)
          SELECT message,issue,? FROM discord_incoming WHERE message=? AND issue=? AND outcome=?`,
        )
          .run(reply.payload, n.messageId, reply.issue, result);
        if (!staged.changes) return false;
        this.db.exec("COMMIT");
        return true;
      } finally {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      }
    }
    return this.recordOutcome(n, result, attachments);
  }
  private recordOutcome(
    n: Envelope,
    result: Outcome,
    attachments: string[],
    binding?: string,
  ) {
    return !!this.db.prepare(
      `UPDATE discord_incoming SET outcome=?,attachments=?,reply_binding=?
      WHERE message=? AND account=? AND guild=? AND channel=? AND generation=?
      AND outcome IN ('checking','applying')
      AND (?=0 OR ${ownsIssue})`,
    )
      .run(
        result,
        result === "clarify" ? JSON.stringify(attachments) : null,
        binding ??
          (result === "status" || result === "clarify" ? "none" : null),
        n.messageId,
        n.accountId,
        n.guildId,
        n.channelId,
        n.generation,
        Number(result === "status" || result === "clarify"),
      ).changes;
  }
  hasStagedReplies(message?: string) {
    return !!(message === undefined
      ? this.db.prepare("SELECT 1 FROM discord_reply_queue LIMIT 1").get()
      : this.db.prepare("SELECT 1 FROM discord_reply_queue WHERE message=?")
        .get(message));
  }
  // These may be different SQLite files. Replaying the reservation after
  // either commit never replays a command or an external write.
  flushReplies(q: Queue) {
    // Only the oldest outstanding reply per issue can advance. Rotate past
    // failing heads so a full page of conflicts cannot starve other cases.
    const scan = this.db.prepare(
      `SELECT r.rowid AS position,r.*,i.outcome,i.reply_binding FROM discord_reply_queue r
      JOIN discord_incoming i USING(message)
      WHERE r.rowid>? AND r.rowid<=? AND NOT EXISTS(SELECT 1 FROM discord_reply_queue earlier
        WHERE earlier.issue=r.issue AND earlier.rowid<r.rowid)
      ORDER BY r.rowid LIMIT ?`,
    );
    const after = Number(
      this.db.prepare("SELECT position FROM discord_staged_cursor WHERE id=1")
        .get()!.position,
    );
    const page = scan.all(after, Number.MAX_SAFE_INTEGER, 100);
    if (page.length < 100 && after > 0) {
      page.push(...scan.all(0, after, 100 - page.length));
    }
    const last = page.at(-1)?.position ?? 0;
    if (last !== after) {
      this.db.prepare(
        "UPDATE discord_staged_cursor SET position=? WHERE id=1 AND position=?",
      ).run(last, after);
    }
    for (const row of page) {
      if (row.outcome === "status" || row.outcome === "clarify") {
        if (row.reply_binding !== replyBinding(String(row.payload))) continue;
        try {
          q.outbox.reserveReply(
            Number(row.issue),
            String(row.message),
            String(row.payload),
          );
        } catch {
          // Keep the original message and payload for reconciliation.
          continue;
        }
      } else if (row.outcome !== "withdrawn" && row.outcome !== "reviewed") {
        continue;
      }
      this.db.prepare(
        "DELETE FROM discord_reply_queue WHERE message=? AND payload=?",
      ).run(row.message, row.payload);
    }
  }
  // Internal review queue. Re-read the current message before reviewing a
  // candidate. These IDs alone never authorize an operation or a reply.
  private visible(q: Queue, target: DiscordTarget) {
    const job = q.get(target.issue);
    return !!job && job.hold !== "security" && !q.github.get(target.issue) &&
      this.matches(target);
  }
  candidates(q: Queue, target: DiscordTarget, limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw Error("Invalid page");
    }
    if (!this.visible(q, target)) return [];
    return this.db.prepare(`SELECT message,attachments FROM discord_incoming
      WHERE issue=? AND generation=? AND account=? AND guild=? AND channel=?
      AND outcome='clarify' ORDER BY length(message),message LIMIT ?`)
      .all(
        target.issue,
        target.generation,
        target.accountId,
        target.guildId,
        target.threadId,
        limit,
      )
      .map((row) => ({
        messageId: String(row.message),
        attachments: JSON.parse(String(row.attachments)) as string[],
      }));
  }
  completeCandidate(q: Queue, target: DiscordTarget, messageId: string) {
    if (!this.visible(q, target)) return false;
    return !!this.db.prepare(
      `UPDATE discord_incoming SET outcome='reviewed',attachments=NULL
      WHERE issue=? AND generation=? AND account=? AND guild=? AND channel=?
        AND message=? AND outcome='clarify'`,
    ).run(
      target.issue,
      target.generation,
      target.accountId,
      target.guildId,
      target.threadId,
      messageId,
    ).changes;
  }
}
