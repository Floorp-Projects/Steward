import { formalExpired, type FormalWindow } from "./formal_window.ts";
import { ReplyAudit, replyMatches } from "./discord_reply_evidence.ts";
import { BeforeDispatch, type Outbox } from "./outbox.ts";
import { contention } from "./sqlite_contention.ts";
import { ThreadRegistry } from "./discord_creation.ts";
import { currentRendering } from "./discord_guidance.ts";
import type { DatabaseSync } from "node:sqlite";
import { LegacyStore } from "./legacy_store.ts";

// The operator maps the migration inventory's aliases to a verified destination.
// Keep the original binding for reconciliation, even after ownership changes.
export type DiscordTarget = {
  issue: number;
  account: string;
  channel: string;
  thread: string;
  generation: number;
  accountId: string;
  guildId: string;
  channelId: string;
  threadId: string;
};
export type Intent = {
  key: string;
  serial: number;
  target: DiscordTarget;
  fingerprint: string;
};

// Use the very same SQLite database as LegacyStore. A durable claim precedes
// the POST. No transaction spans a request and no messages are stored here.
export class DiscordDeliveryStore {
  readonly creations: ThreadRegistry;
  readonly threads: LegacyStore;
  constructor(private db: DatabaseSync) {
    this.threads = new LegacyStore(db);
    this.creations = new ThreadRegistry(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS discord_routes(
        issue INTEGER PRIMARY KEY, account TEXT NOT NULL, guild TEXT NOT NULL,
        channel TEXT NOT NULL, thread TEXT NOT NULL UNIQUE);
      CREATE INDEX IF NOT EXISTS discord_route_accounts ON discord_routes(account);
      CREATE TABLE IF NOT EXISTS discord_posts(
        operation TEXT PRIMARY KEY, issue INTEGER NOT NULL, serial INTEGER NOT NULL,
        fingerprint TEXT NOT NULL, dispatching INTEGER NOT NULL, receipt TEXT UNIQUE,
        UNIQUE(issue,serial));
      CREATE UNIQUE INDEX IF NOT EXISTS discord_waiting
        ON discord_posts(issue) WHERE receipt IS NULL;
      CREATE TABLE IF NOT EXISTS discord_post_sources(
        operation TEXT PRIMARY KEY REFERENCES discord_posts(operation),
        generation INTEGER NOT NULL, rendering INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS discord_busy BEFORE UPDATE OF owner ON legacy
      WHEN NEW.owner<>OLD.owner AND EXISTS(
        SELECT 1 FROM discord_posts WHERE issue=OLD.issue AND dispatching=1)
      BEGIN SELECT RAISE(IGNORE); END;`);
  }
  // Read-only, including during emergency mode. No command or reply is
  // retried here. A send-only registry has no intake observations.
  private replies = new ReplyAudit();
  // Inspect only open post claims. A dispatch marker may outlive its sender.
  postState() {
    const row = this.db.prepare(`SELECT
      EXISTS(SELECT 1 FROM discord_posts WHERE receipt IS NULL AND dispatching=1) AS sending,
      EXISTS(SELECT 1 FROM discord_posts WHERE receipt IS NULL AND dispatching=0) AS uncertain,
      EXISTS(SELECT 1 FROM discord_posts WHERE receipt IS NULL AND dispatching NOT IN (0,1)) AS invalid`)
      .get()!;
    if (row.invalid) return "unavailable" as const;
    return row.sending
      ? "dispatching" as const
      : row.uncertain
      ? "lookupOnly" as const
      : "idle" as const;
  }
  inboxState(outbox: Outbox) {
    if (
      !this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_incoming'",
      ).get()
    ) return;
    const row = this.db.prepare(`SELECT CASE
       WHEN EXISTS(SELECT 1 FROM discord_incoming WHERE outcome IN ('checking','applying','unconfirmed') AND outcome='unconfirmed') THEN 2
       WHEN EXISTS(SELECT 1 FROM discord_incoming WHERE outcome IN ('checking','applying','unconfirmed')) THEN 1 ELSE 0 END AS state`)
      .get();
    const audit = this.replies.page(this.db, outbox);
    return row?.state === 2 || audit === "unconfirmed"
      ? "unconfirmed" as const
      : row?.state === 1 || audit === "waiting"
      ? "waiting" as const
      : "idle" as const;
  }
  // Inspect the durable registry even when replies are disabled or the
  // queue was restored from an earlier backup. Never flush on this path.
  waiting() {
    if (this.creations.pending()) return true;
    if (
      this.db.prepare(
        "SELECT 1 FROM discord_posts WHERE receipt IS NULL LIMIT 1",
      ).get()
    ) return true;
    const tables = this.db.prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('discord_incoming','discord_reply_queue')",
    ).get()?.n;
    if (tables === 0) return false;
    if (tables !== 2) throw Error("Incomplete Discord inbox");
    return !!this.db.prepare(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM discord_incoming WHERE outcome='applying')
      OR EXISTS(SELECT 1 FROM discord_reply_queue)`,
    ).get();
  }
  matches(t: DiscordTarget, writing: boolean) {
    const row = this.threads.get(t.issue);
    return !!row && row.thread === t.thread && row.channel === t.channel &&
      row.account === t.account &&
      (writing
        ? row.owner === "steward" && row.generation === t.generation &&
          !this.db.prepare(`SELECT 1 WHERE
            EXISTS(SELECT 1 FROM discord_routes WHERE account<? OR account>?) OR
            EXISTS(SELECT 1 FROM discord_routes WHERE issue=? AND (guild<>? OR channel<>? OR thread<>?)) OR
            EXISTS(SELECT 1 FROM discord_routes WHERE thread=? AND issue<>?)`)
            .get(
              t.accountId,
              t.accountId,
              t.issue,
              t.guildId,
              t.channelId,
              t.threadId,
              t.threadId,
              t.issue,
            )
        : row.generation >= t.generation);
  }
  // A verified inbound observation can precede the first outbound claim.
  // Pin the same route in either direction under the ownership write lock.
  private bind(t: DiscordTarget) {
    if (!this.matches(t, true)) return false;
    this.db.prepare("INSERT OR IGNORE INTO discord_routes VALUES(?,?,?,?,?)")
      .run(t.issue, t.accountId, t.guildId, t.channelId, t.threadId);
    return !!this.db.prepare(
      "SELECT 1 FROM discord_routes WHERE issue=? AND account=? AND guild=? AND channel=? AND thread=?",
    )
      .get(t.issue, t.accountId, t.guildId, t.channelId, t.threadId);
  }
  bindIncoming(t: DiscordTarget) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.bind(t)) return false;
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  // Only for read-only recovery. Reconstruct the original route from the
  // inventory and verify it against the immutable fingerprint before any GET.
  original(key: string) {
    const saved = this.db.prepare(
      `SELECT p.issue,r.account,r.guild,r.channel,r.thread,s.generation,s.rendering
      FROM discord_post_sources s JOIN discord_posts p USING(operation)
      JOIN discord_routes r ON r.issue=p.issue WHERE s.operation=?`,
    ).get(key);
    if (!saved) return null;
    const issue = Number(saved.issue), thread = this.threads.get(issue);
    if (!thread) throw Error("Missing Discord inventory");
    const target: DiscordTarget = {
      issue,
      account: thread.account,
      channel: thread.channel,
      thread: thread.thread,
      accountId: String(saved.account),
      guildId: String(saved.guild),
      channelId: String(saved.channel),
      threadId: String(saved.thread),
      generation: Number(saved.generation),
    };
    return { target, rendering: Number(saved.rendering) };
  }
  get(key: string) {
    return this.db.prepare(
      "SELECT issue,serial,dispatching,fingerprint,receipt FROM discord_posts WHERE operation=?",
    ).get(key);
  }
  suppress(key: string, issue: number, serial: number, fingerprint: string) {
    const receipt = "discord/suppressed/" + serial;
    this.db.prepare(
      "INSERT OR IGNORE INTO discord_posts VALUES(?,?,?,?,0,?)",
    ).run(key, issue, serial, fingerprint, receipt);
    const row = this.get(key);
    if (row?.fingerprint !== fingerprint || row.receipt !== receipt) {
      throw Error("Discord decision conflict");
    }
    return receipt;
  }
  inheritedProgress(issue: number) {
    const n = this.db.prepare("SELECT completed FROM handoffs WHERE issue=?")
      .get(issue)?.completed;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw Error("Unknown Discord progress");
    }
    return n;
  }
  currentReply(issue: number, payload: string) {
    return replyMatches(this.db, issue, payload);
  }
  begin(
    { key, serial, target: t, fingerprint }: Intent,
    expectedProgress?: number,
    replyPayload?: string,
    reviewWindow?: FormalWindow,
    assertReservation?: () => void,
  ) {
    // Only a failed BEGIN proves this attempt never obtained a reservation.
    // Receipt writes and unknown outcomes must still go through lookup.
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (contention(error)) throw new BeforeDispatch("Discord ledger busy");
      throw error;
    }
    try {
      if (
        !this.bind(t) ||
        (replyPayload !== undefined &&
          !this.currentReply(t.issue, replyPayload)) ||
        (expectedProgress !== undefined &&
          this.inheritedProgress(t.issue) !== expectedProgress)
      ) return false;
      assertReservation?.();
      if (reviewWindow && formalExpired(reviewWindow)) return false;
      const claimed = this.db.prepare(
        `INSERT OR IGNORE INTO discord_posts
           SELECT ?,issue,?,?,1,NULL FROM discord_routes
           WHERE issue=? AND account=? AND guild=? AND channel=? AND thread=?
           AND NOT EXISTS(SELECT 1 FROM discord_posts WHERE issue=? AND serial>=?)`,
      ).run(
        key,
        serial,
        fingerprint,
        t.issue,
        t.accountId,
        t.guildId,
        t.channelId,
        t.threadId,
        t.issue,
        serial,
      );
      if (!claimed.changes) return false;
      this.db.prepare("INSERT INTO discord_post_sources VALUES(?,?,?)").run(
        key,
        t.generation,
        currentRendering,
      );
      assertReservation?.();
      if (reviewWindow && formalExpired(reviewWindow)) return false;
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  // A missing response is not permission to resend. The operation remains
  // the only outstanding post for this issue, including across a rollback.
  uncertain(intent: Intent) {
    this.db.prepare(
      "UPDATE discord_posts SET dispatching=0 WHERE operation=? AND fingerprint=?",
    ).run(intent.key, intent.fingerprint);
  }
  confirm(
    intent: Intent,
    receipt: string,
    rendering: number | null = currentRendering,
  ) {
    const t = intent.target;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A rollback may have changed the owner during the GET. Keep the
      // original generation and destination, including for historical reads.
      if (!this.matches(t, false)) return false;
      const source = this.db.prepare(
        "SELECT generation,rendering FROM discord_post_sources WHERE operation=?",
      ).get(intent.key);
      if (
        rendering === null ? !!source : source?.generation !== t.generation ||
          source.rendering !== rendering
      ) return false;
      const result = this.db.prepare(
        `UPDATE discord_posts SET dispatching=0,receipt=?
         WHERE operation=? AND fingerprint=? AND issue=? AND serial=?
         AND (receipt IS NULL OR receipt=?) AND EXISTS(
           SELECT 1 FROM discord_routes WHERE issue=? AND account=? AND guild=? AND channel=? AND thread=?)`,
      ).run(
        receipt,
        intent.key,
        intent.fingerprint,
        t.issue,
        intent.serial,
        receipt,
        t.issue,
        t.accountId,
        t.guildId,
        t.channelId,
        t.threadId,
      );
      if (result.changes !== 1) return false;
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
}
