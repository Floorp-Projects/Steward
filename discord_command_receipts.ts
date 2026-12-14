import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Envelope } from "./discord_inbox.ts";

// A message ID alone cannot identify an attempt after restoring a different
// backup. Bind a fresh local attempt to the exact route in the inbox.
export type CommandReceipt = { message: string; binding: string };
export function commandReceipt(
  n: Envelope,
  issue: number | null,
  attempt: string,
): CommandReceipt {
  return {
    message: n.messageId,
    binding: createHash("sha256").update(JSON.stringify([
      "discord-command-v1",
      attempt,
      n.messageId,
      n.accountId,
      n.guildId,
      n.channelId,
      n.generation,
      issue,
    ])).digest("hex"),
  };
}
export function saveDecision(
  db: DatabaseSync,
  receipt: CommandReceipt,
  audit: number | bigint,
  ok: boolean,
) {
  const { message, binding } = receipt;
  if (
    !/^[1-9][0-9]{0,19}$/.test(message) || !/^[a-f0-9]{64}$/.test(binding) ||
    !db.prepare(`INSERT INTO discord_decisions(message,binding,audit)
 SELECT ?,?,id FROM audit WHERE id=? AND actor LIKE 'discord/%'
 AND action IN ('pause','resume','emergency','priority','handoff','reinvestigate')
 AND allowed=? AND (allowed=0 OR EXISTS(SELECT 1 FROM discord_commands WHERE id=?))`)
      .run(message, binding, audit, Number(ok), message).changes
  ) throw Error("Discord decision unavailable");
}
export function readDecision(
  db: DatabaseSync,
  { message, binding }: CommandReceipt,
) {
  const row = db.prepare(`SELECT a.allowed FROM discord_decisions d
 JOIN audit a ON a.id=d.audit WHERE d.message=? AND d.binding=?
 AND a.actor LIKE 'discord/%' AND a.action IN ('pause','resume','emergency','priority','handoff','reinvestigate')
 AND ((a.allowed=0 AND a.reason IS NOT NULL AND a.reason!='applied')
 OR (a.allowed=1 AND a.reason='applied' AND EXISTS(SELECT 1 FROM discord_commands WHERE id=d.message)))`)
    .get(message, binding);
  return row?.allowed === 1
    ? "accepted" as const
    : row?.allowed === 0
    ? "denied" as const
    : undefined;
}
