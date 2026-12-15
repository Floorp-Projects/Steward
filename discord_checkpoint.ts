import { requireBinding } from "./existing_queue.ts";
import { measurementAnchor } from "./discord_measurements.ts";
import type { Transfer } from "./discord_progress.ts";
import { createHash } from "node:crypto";
import { registrationSchema } from "./legacy_store.ts";
import type { DatabaseSync } from "node:sqlite";

// Fixed table names and unique ordering keys. Scope the comparison to the
// Discord handoff so unrelated changes in a shared DB do not change the point.
const queueTables = [
  ["settings", "id"],
  ["mode_revision", "id"],
  ["audit", "id", "WHERE actor LIKE 'discord/%'"],
  ["operations", "id", "WHERE target='discord'"],
  ["discord_commands", "id"],
  ["discord_decisions", "message"],
] as const;
const deliveryTables = [
  ["legacy", "issue"],
  ["handoffs", "issue"],
  ["inherited", "ref"],
  ["inherited_completions", "ref"],
  ["discord_creations", "issue"],
  ["discord_routes", "issue"],
  ["discord_posts", "operation"],
  ["discord_post_sources", "operation"],
  ["discord_attempts", "message"],
  // Staged replies are consumed in insertion order within each issue.
  ["discord_reply_queue", "rowid"],
  ["discord_staged_cursor", "id"],
  ["discord_incoming", "message"],
  ["discord_connect_attempts", "account,started"],
] as const;

// A shared database must be supplied as one identical stopped image.
// Otherwise never treat two different combined images as independent
// ledgers: doing so would hide one of their ownership or receipt histories.
export function separateDiscordLedgers(q: DatabaseSync, d: DatabaseSync) {
  const absent = (db: DatabaseSync, names: string[]) => {
    const has = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE",
    );
    return names.every((name) => !has.get(name));
  };
  return absent(q, [
    ...deliveryTables.map(([name]) => name),
    "handoff_registrations",
    "discord_measurements",
  ]) &&
    absent(d, [
      ...queueTables.map(([name]) => name),
      "receiver_identity",
      "github_intake",
      "jobs",
    ]);
}

function receiverIdentity(q: DatabaseSync) {
  if (
    !q.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name='receiver_identity' COLLATE NOCASE",
    ).get()
  ) return;
  const row = q.prepare(
    "SELECT installation FROM receiver_identity WHERE singleton=1",
  ).get();
  const id = row?.installation;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
    throw Error("Invalid receiver installation");
  }
  requireBinding(q, id);
  return id;
}

export function discordCheckpoint(
  q: DatabaseSync,
  d: DatabaseSync,
  inventoryDigest: string | undefined,
  decisions: ReadonlyMap<string, string>,
  operations?: ReadonlyMap<
    number,
    { receipt: string; error: null } | { withdrawn: 1 }
  >,
  transfer?: Transfer,
) {
  const completed = new Set(transfer?.completions.map((c) => c.ref));
  const hash = createHash("sha256");
  // Registration rows are already checked against the hashed handoffs.
  // Preserve existing anchors for complete ledgers, but distinguish loss
  // of both the registration table and its trigger from that verified state.
  const scope = registrationSchema(d)
    ? "steward-discord-v1"
    : "steward-discord-pre-registration-v1";
  hash.update(
    JSON.stringify([scope, inventoryDigest ?? null]) + "\n",
  );
  // A restored queue can have identical Discord rows but belong to a
  // different installation. Legacy unbound queues keep their old anchors.
  const installation = receiverIdentity(q);
  if (installation !== undefined) {
    hash.update(JSON.stringify(["steward-receiver-v1", installation]) + "\n");
  }
  const anchor = measurementAnchor(d, inventoryDigest);
  if (anchor) {
    hash.update(JSON.stringify(["discord-measurements-v1", ...anchor]) + "\n");
  }
  let candidate: ReturnType<typeof createHash> | undefined;
  const add = (value: unknown, after?: unknown) => {
    const line = JSON.stringify(value) + "\n";
    hash.update(line);
    candidate?.update(
      after === undefined ? line : JSON.stringify(after) + "\n",
    );
  };
  for (const [db, tables] of [[q, queueTables], [d, deliveryTables]] as const) {
    const exists = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
    );
    for (const [table, key, filter] of tables) {
      const present = !!exists.get(table);
      // Preserve anchors issued before the paced receiver existed.
      if (!present && table === "discord_connect_attempts") continue;
      add([table, present]);
      if (!present) continue;
      // Predict only the planned receipt, decision or ownership changes
      // before writing a detached copy.
      if (
        !candidate && ((table === "discord_incoming" && decisions.size) ||
          (table === "operations" && operations?.size) ||
          (table === "legacy" && transfer?.issues.size))
      ) {
        candidate = hash.copy();
      }
      // Completion refs are ASCII aliases. Merge new rows into the same
      // binary ordering as SQLite without touching the original digest.
      const inserts = table === "inherited_completions" && transfer
        ? transfer.completions.slice().sort((a, b) =>
          a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0
        )
        : [];
      let index = 0;
      const appendBefore = (ref?: string) => {
        while (
          index < inserts.length &&
          (ref === undefined || inserts[index].ref < ref)
        ) {
          if (!candidate) throw Error("Missing projected checkpoint");
          candidate.update(JSON.stringify(inserts[index++]) + "\n");
        }
      };
      const columns = table === "discord_reply_queue"
        ? "rowid AS position,*"
        : "*";
      for (
        const row of db.prepare(
          "SELECT " + columns + " FROM " + table + " " + (filter ?? "") +
            " ORDER BY " + key,
        ).iterate()
      ) {
        if (inserts.length) appendBefore(String(row.ref));
        const outcome = table === "discord_incoming"
          ? decisions.get(String(row.message))
          : undefined;
        const change = table === "operations"
          ? operations?.get(Number(row.id))
          : undefined;
        const switched =
          transfer && (table === "legacy" || table === "handoffs") &&
            transfer.issues.has(Number(row.issue))
            ? table === "legacy" ? { ...row, owner: transfer.owner } : {
              ...row,
              generation: Number(row.generation) + 1,
              completed: Number(row.completed) +
                (transfer.counts.get(Number(row.issue)) ?? 0),
            }
            : table === "inherited" && completed.has(String(row.ref))
            ? { ...row, pending: 0 }
            : undefined;
        add(
          row,
          outcome
            ? { ...row, outcome }
            : change
            ? { ...row, ...change }
            : switched,
        );
      }
      appendBefore();
    }
  }
  const checkpoint = "sha256:" + hash.digest("hex");
  return {
    measurementRecordPresent: !!anchor,
    checkpoint,
    expectedCandidate: candidate
      ? "sha256:" + candidate.digest("hex")
      : checkpoint,
  };
}
