import { discordId } from "./discord_id.ts";
import { readHandoff } from "./legacy_store.ts";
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

// Bind the outcome to the original audit, including its subject and reason.
// This detects mixed backup rows without copying audit details to the inbox.
function evidence(
  db: DatabaseSync,
  receipt: CommandReceipt,
  audit: number | bigint,
) {
  const row = db.prepare(
    `SELECT id,actor,action,before,after,allowed,reason,ts FROM audit
 WHERE id=? AND actor LIKE 'discord/%'
 AND action IN ('pause','resume','emergency','priority','handoff','reinvestigate')
 AND ((allowed=0 AND reason IS NOT NULL AND reason!='applied')
 OR (allowed=1 AND reason='applied' AND EXISTS(SELECT 1 FROM discord_commands WHERE id=?)))`,
  ).get(audit, receipt.message);
  if (!row) return;
  return {
    binding: createHash("sha256").update(JSON.stringify([receipt.binding, row]))
      .digest("hex"),
    accepted: row.allowed === 1,
  };
}
export function saveDecision(
  db: DatabaseSync,
  receipt: CommandReceipt,
  audit: number | bigint,
  ok: boolean,
) {
  const proof = evidence(db, receipt, audit);
  if (
    !proof || proof.accepted !== ok ||
    !/^[1-9][0-9]{0,19}$/.test(receipt.message) ||
    !/^[a-f0-9]{64}$/.test(receipt.binding) ||
    !db.prepare(
      "INSERT INTO discord_decisions(message,binding,audit) VALUES(?,?,?)",
    ).run(receipt.message, proof.binding, audit).changes
  ) {
    throw Error("Discord decision unavailable");
  }
}
export function readDecision(db: DatabaseSync, receipt: CommandReceipt) {
  const row = db.prepare(
    "SELECT audit,binding FROM discord_decisions WHERE message=?",
  ).get(receipt.message);
  if (!row || typeof row.audit !== "number") return;
  const proof = evidence(db, receipt, row.audit);
  if (!proof || proof.binding !== row.binding) return;
  return proof.accepted ? "accepted" as const : "denied" as const;
}

export function storedReceipt(row: Record<string, unknown>) {
  if (typeof row.attempt !== "string") return;
  const notice = {
    messageId: String(row.message),
    accountId: String(row.account),
    guildId: String(row.guild),
    channelId: String(row.channel),
    generation: Number(row.generation),
  };
  return {
    notice,
    receipt: commandReceipt(
      notice,
      row.issue === null ? null : Number(row.issue),
      row.attempt,
    ),
  };
}
// An interrupted command pins its owner until reconciliation. Completed
// history may predate a handoff, but cannot come from a future owner.
export const incomingBindings = `SELECT i.*, h.generation AS currentGeneration,
  r.account AS bot, r.guild AS server, r.thread AS destination, other.issue AS otherIssue
  FROM discord_incoming i LEFT JOIN handoffs h ON h.issue=i.issue
  LEFT JOIN discord_routes r ON r.issue=i.issue
  LEFT JOIN discord_routes other ON other.thread=i.channel AND other.issue<>i.issue`;

export function validIncoming(row: Record<string, unknown>) {
  const generation = row.generation;
  if (
    ![row.message, row.account, row.guild, row.channel].every(discordId) ||
    typeof generation !== "number" || !Number.isSafeInteger(generation) ||
    generation < 0 ||
    ![
      "checking",
      "applying",
      "accepted",
      "denied",
      "withdrawn",
      "status",
      "clarify",
      "reviewed",
      "unconfirmed",
    ].includes(String(row.outcome))
  ) return false;
  // Emergency controls and withdrawals without an original have no Issue.
  if (row.issue === null) {
    return !["status", "clarify", "reviewed"].includes(String(row.outcome));
  }
  return typeof row.currentGeneration === "number" && generation % 2 === 1 &&
    (row.outcome === "applying"
      ? generation === row.currentGeneration
      : generation <= row.currentGeneration) &&
    row.otherIssue === null &&
    (row.bot === null ||
      (row.bot === row.account && row.server === row.guild &&
        row.destination === row.channel));
}

// The caller owns a detached inbox or has confirmed all receivers stopped.
// Never run an input, reserve a reply, or change the posting owner here.
export function recoverCommandDecisions(
  db: DatabaseSync,
  read: (receipt: CommandReceipt) => ReturnType<typeof readDecision>,
) {
  const counts = { accepted: 0, denied: 0, held: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    const changes = () =>
      Number(db.prepare("SELECT total_changes() AS total").get()!.total);
    const before = changes();
    const rows = db.prepare(
      `SELECT b.*,a.attempt FROM (${incomingBindings}) b LEFT JOIN discord_attempts a USING(message) WHERE outcome='applying'`,
    )
      .all();
    const finish = db.prepare(
      "UPDATE discord_incoming SET outcome=? WHERE message=? AND outcome='applying'",
    );
    for (const row of rows) {
      const valid = validIncoming(row) && (row.issue === null ||
        readHandoff(db, Number(row.issue))?.generation === row.generation);
      const saved = valid && storedReceipt(row);
      const result = saved && read(saved.receipt);
      if (!result) {
        counts.held++;
        continue;
      }
      if (finish.run(result, row.message).changes !== 1) {
        throw Error("Decision changed");
      }
      counts[result]++;
    }
    if (changes() - before !== counts.accepted + counts.denied) {
      throw Error("Unexpected recovery write");
    }
    db.exec("COMMIT");
    return counts;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
