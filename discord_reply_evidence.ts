import type { Outbox } from "./outbox.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Keep the original decision across the transfer between two SQLite files.
// A null binding predates this ledger. Never infer permission from a queue copy.
export function replyBinding(payload: string) {
  return createHash("sha256").update("discord-reply-v1\n").update(payload)
    .digest("hex");
}

export function replyMatches(db: DatabaseSync, issue: number, payload: string) {
  const { job, reply } = JSON.parse(payload);
  return job.issue === issue && ["status", "clarify"].includes(reply.kind) &&
    !!db.prepare(`SELECT 1 FROM discord_incoming WHERE message=? AND issue=?
    AND account=? AND guild=? AND channel=? AND generation=? AND outcome=? AND reply_binding=?`)
      .get(
        reply.messageId,
        issue,
        reply.accountId,
        reply.guildId,
        reply.channelId,
        reply.generation,
        reply.kind,
        replyBinding(payload),
      );
}
// Bound work per monitor tick. Keep a mismatch visible until a subsequent
// complete clean pass, even when other pages contain only healthy replies.
export class ReplyAudit {
  private after = "";
  private through = "";
  private last: "idle" | "unconfirmed" | "waiting" = "waiting";
  private mismatch = false;
  page(db: DatabaseSync, outbox: Pick<Outbox, "reservedReply">) {
    const active =
      "outcome IN ('status','clarify') AND reply_binding IS NOT 'none'";
    if (!this.through) {
      this.through = String(
        db.prepare(
          "SELECT max(message) AS last FROM discord_incoming WHERE " + active,
        ).get()?.last ?? "",
      );
    }
    const rows = db.prepare(
      `SELECT message,issue,reply_binding FROM discord_incoming
      WHERE ${active} AND message>? AND message<=? ORDER BY message LIMIT 32`,
    ).all(this.after, this.through);
    const staged = db.prepare(
      "SELECT issue,payload FROM discord_reply_queue WHERE message=?",
    );
    for (const row of rows) {
      const message = String(row.message);
      const local = staged.get(message),
        reserved = outbox.reservedReply(message);
      if (
        (!local && !reserved) ||
        [local, reserved].some((r) =>
          r && (r.issue !== row.issue ||
            typeof r.payload !== "string" ||
            replyBinding(r.payload) !== row.reply_binding)
        )
      ) {
        this.mismatch = true;
      }
    }
    this.after = String(rows.at(-1)?.message ?? "");
    if (rows.length < 32 || this.after === this.through) {
      this.last = this.mismatch ? "unconfirmed" : "idle";
      this.after = this.through = "";
      this.mismatch = false;
    }
    if (this.mismatch || this.last === "unconfirmed") return "unconfirmed";
    return db.prepare("SELECT 1 FROM discord_reply_queue LIMIT 1").get()
      ? "waiting"
      : this.last;
  }
}
