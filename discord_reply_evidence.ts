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
