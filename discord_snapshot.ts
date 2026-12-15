import { inspectGatewayWindow } from "./discord_retry_window.ts";
import {
  discordCheckpoint,
  separateDiscordLedgers,
} from "./discord_checkpoint.ts";
import { replyBinding } from "./discord_reply_evidence.ts";
import { readInventoryFile } from "./discord_inventory_file.ts";
import { inventory } from "./legacy_migration.ts";
import { timestamp } from "./github_intake.ts";
import { decodeCreation, matchesCreation } from "./discord_creation.ts";
import {
  incomingBindings,
  readDecision,
  storedReceipt,
  validIncoming,
} from "./discord_command_receipts.ts";
import type { DatabaseSync } from "node:sqlite";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";
import {
  readHandoff,
  registrationSchema,
  registrationsMatch,
} from "./legacy_store.ts";
import { matchesDiscordRecord } from "./discord_delivery.ts";
import { currentRendering } from "./discord_guidance.ts";

function commandSummary(
  q: DatabaseSync,
  d: DatabaseSync,
  changes: Map<string, string>,
) {
  const table = (db: DatabaseSync, name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name);
  const decisions = table(q, "discord_decisions");
  const expected = decisions
    ? Number(q.prepare("SELECT count(*) AS n FROM discord_decisions").get()!.n)
    : 0;
  let verified = 0, recoverable = 0;
  if (table(d, "discord_attempts")) {
    for (
      const row of d.prepare(
        `SELECT i.*,a.attempt FROM discord_attempts a LEFT JOIN discord_incoming i USING(message)`,
      ).iterate()
    ) {
      const saved = storedReceipt(row);
      if (!saved || !row.message) throw Error("Missing command source");
      const result = decisions ? readDecision(q, saved.receipt) : undefined;
      if (!result) {
        if (row.outcome === "accepted") {
          throw Error("Missing accepted decision");
        }
        continue;
      }
      if (row.outcome === "applying") {
        changes.set(String(row.message), result);
        recoverable++;
      } else if (row.outcome !== result) throw Error("Conflicting decision");
      verified++;
    }
  }
  if (verified !== expected) throw Error("Unmatched decision");
  return { verified, recoverable };
}

// A send-only installation may have no inbox. A reply always requires its
// original incoming record, even if the user subsequently withdrew it.
function inboxSummary(
  q: DatabaseSync,
  d: DatabaseSync,
  changes: Map<string, string>,
) {
  const commands = commandSummary(q, d, changes);
  const present = d.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_incoming'",
  ).get();
  if (!present) {
    if (
      q.prepare(
        "SELECT 1 FROM operations WHERE target='discord' AND event='reply'",
      ).get() ||
      d.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_reply_queue'",
      ).get()
    ) throw Error("Missing inbox");
    return null;
  }
  const expected = new Set<string>();
  let legacyReplies = 0;
  for (const row of d.prepare(incomingBindings).iterate()) {
    if (!validIncoming(row)) throw Error("Conflicting Discord intake history");
    const active = row.outcome === "status" || row.outcome === "clarify";
    if (row.reply_binding == null) {
      if (active) legacyReplies++;
    } else {
      if (
        !active && row.outcome !== "withdrawn" && row.outcome !== "reviewed"
      ) throw Error("Unexpected reply decision");
      if (row.reply_binding === "none") continue;
      if (
        typeof row.reply_binding !== "string" ||
        !/^[0-9a-f]{64}$/.test(row.reply_binding)
      ) throw Error("Invalid reply binding");
      if (active) expected.add(String(row.message));
    }
  }
  const source = d.prepare("SELECT * FROM discord_incoming WHERE message=?");
  function validate(issue: unknown, payload: unknown) {
    const { job, reply } = JSON.parse(String(payload));
    const incoming = source.get(reply.messageId);
    if (
      !incoming || job.issue !== issue || incoming.issue !== issue ||
      (incoming.reply_binding != null &&
        incoming.reply_binding !== replyBinding(String(payload))) ||
      incoming.channel !== reply.channelId ||
      incoming.account !== reply.accountId ||
      incoming.guild !== reply.guildId ||
      incoming.generation !== reply.generation ||
      !["status", "clarify"].includes(reply.kind) ||
      ![reply.kind, "withdrawn", "reviewed"].includes(incoming.outcome)
    ) throw Error("Unverified reply");
    expected.delete(reply.messageId);
    return reply.messageId;
  }
  const reservation = q.prepare(
    `SELECT issue,payload FROM operations WHERE target='discord' AND event='reply'
 AND json_extract(payload,'$.reply.messageId')=?`,
  );
  let staged = 0, reserved = 0;
  for (const row of d.prepare("SELECT * FROM discord_reply_queue").iterate()) {
    const saved = reservation.get(row.message);
    if (
      validate(row.issue, row.payload) !== row.message ||
      (saved && (saved.issue !== row.issue || saved.payload !== row.payload))
    ) throw Error("Conflicting reply");
    staged++;
  }
  for (
    const row of q.prepare(
      "SELECT issue,payload FROM operations WHERE target='discord' AND event='reply'",
    ).iterate()
  ) {
    validate(row.issue, row.payload);
    reserved++;
  }
  if (expected.size) throw Error("Missing Discord reply reservation");
  const totals = d.prepare(
    `SELECT count(*) FILTER(WHERE outcome='applying') AS applying,
 count(*) FILTER(WHERE outcome IN ('checking','unconfirmed')) AS unresolved
 FROM discord_incoming`,
  ).get()!;
  return {
    commands,
    legacyReplies,
    applying: Number(totals.applying),
    unresolved: Number(totals.unresolved),
    staged,
    reserved,
  };
}

function creationSummary(
  q: DatabaseSync,
  d: DatabaseSync,
  created: Set<number>,
) {
  const count = { pending: 0, confirmed: 0 };
  if (
    !d.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_creations'",
    ).get()
  ) return count;
  const opened = q.prepare(
    `SELECT g.revision,g.updatedAt FROM operations o JOIN github_intake g USING(issue)
       WHERE o.target='discord' AND o.issue=? AND o.event='opened' AND g.tracked=1`,
  );
  const attempted = q.prepare(
    "SELECT 1 FROM operations WHERE target='discord' AND issue=? AND (tries<>0 OR generation<>0 OR receipt IS NOT NULL)",
  );
  const conflict = d.prepare(
    `SELECT 1 WHERE EXISTS(SELECT 1 FROM legacy WHERE issue=? OR thread=?)
 OR EXISTS(SELECT 1 FROM handoffs WHERE issue=?) OR EXISTS(SELECT 1 FROM discord_routes WHERE issue=?)
 OR EXISTS(SELECT 1 FROM discord_posts WHERE issue=?)`,
  );
  const accounts = new Set<string>(), bots = new Set<string>();
  for (const row of d.prepare("SELECT * FROM discord_creations").iterate()) {
    const p = decodeCreation(row);
    const intake = p && opened.get(p.issue);
    if (
      !p || !intake || typeof intake.revision !== "number" ||
      !Number.isSafeInteger(intake.revision) ||
      intake.revision < p.intakeRevision || !timestamp(intake.updatedAt) ||
      intake.updatedAt < p.version ||
      (intake.revision === p.intakeRevision && intake.updatedAt !== p.version)
    ) throw Error("Missing or stale Discord opening");
    accounts.add(p.account);
    bots.add(p.accountId);
    if (row.thread === null) {
      if (
        attempted.get(p.issue) ||
        conflict.get(p.issue, p.thread, p.issue, p.issue, p.issue)
      ) throw Error("Conflicting Discord reservation");
      count.pending++;
    } else {
      if (!matchesCreation(d, p, row.thread)) {
        throw Error("Conflicting Discord receipt");
      }
      created.add(p.issue);
      count.confirmed++;
    }
  }
  for (
    const row of d.prepare("SELECT DISTINCT account FROM handoffs").iterate()
  ) accounts.add(String(row.account));
  for (
    const row of d.prepare("SELECT DISTINCT account FROM discord_routes")
      .iterate()
  ) bots.add(String(row.account));
  if (accounts.size > 1 || bots.size > 1) {
    throw Error("Conflicting Discord account");
  }
  return count;
}

// Compare immutable import rows, before overlaying ownership or progress.
// Exclude only creations whose opening and receipt have both been checked.
function verifyInventory(d: DatabaseSync, created: Set<number>, source: Copy) {
  const original = inventory(readInventoryFile(source), "legacy");
  if (!original.ok) throw Error("Invalid inventory");
  const total = original.threads.size;
  for (
    const row of d.prepare("SELECT issue,account,original FROM handoffs")
      .iterate()
  ) {
    const issue = Number(row.issue);
    if (created.has(issue)) continue;
    if (
      row.account !== original.account ||
      row.original !== JSON.stringify(original.threads.get(issue)) ||
      !original.threads.delete(issue)
    ) throw Error("Unexpected imported thread");
  }
  if (original.threads.size) throw Error("Missing imported thread");
  return total;
}

async function compare(
  q: DatabaseSync,
  d: DatabaseSync,
  changes: Map<string, string>,
  source?: Copy,
) {
  const created = new Set<number>();
  if (!registrationsMatch(d)) return null;
  const creations = creationSummary(q, d, created);
  // Separate post-import acknowledgements from old progress whose
  // original owner is unknown. Neither count confirms a Discord post.
  const progress = d.prepare(`SELECT count(generation) AS recorded,
    count(*) FILTER(WHERE generation IS NULL) AS baseline FROM inherited_completions`)
    .get()!;
  const result = {
    inheritedCompleted: Number(progress.recorded),
    inheritedBaseline: Number(progress.baseline),
    registrationsVerified: registrationSchema(d),
    releaseAllowed: false as const,
    inbox: inboxSummary(q, d, changes),
    gateway: inspectGatewayWindow(d),
    creations,
    verifiedLegacyThreads: source ? verifyInventory(d, created, source) : null,
    threads: 0,
    steward: 0,
    reports: 0,
    pendingReplies: 0,
    pendingRequests: 0,
    confirmed: 0,
    suppressed: 0,
    unconfirmed: 0,
    dispatching: 0,
    lookupOnly: 0,
    pendingUnsent: 0,
    withdrawnUnsent: 0,
    unapplied: 0,
    missingClaims: 0,
  };
  const threads = new Map<
    number,
    NonNullable<ReturnType<typeof readHandoff>>
  >();
  for (const row of d.prepare("SELECT issue FROM handoffs").iterate()) {
    const issue = Number(row.issue), t = readHandoff(d, issue);
    if (!t) return null;
    threads.set(issue, t);
    result.threads++;
    result.steward += Number(t.owner === "steward");
    result.reports += t.reports.length;
    result.pendingRequests += t.requests.filter((r) =>
      r.state === "pending"
    ).length;
    result.pendingReplies +=
      t.replies.filter((r) => r.state === "pending").length;
  }
  if (
    (!threads.size && !result.creations.pending) || d.prepare(`SELECT 1 WHERE
 (SELECT count(DISTINCT account) FROM handoffs)>1 OR
 (SELECT count(DISTINCT account) FROM discord_routes)>1 OR
 EXISTS(SELECT 1 FROM legacy LEFT JOIN handoffs USING(issue) WHERE original IS NULL) OR
 EXISTS(SELECT 1 FROM inherited LEFT JOIN handoffs USING(issue) WHERE original IS NULL) OR
 EXISTS(SELECT 1 FROM inherited_completions LEFT JOIN handoffs USING(issue) WHERE original IS NULL) OR
 EXISTS(SELECT 1 FROM discord_routes LEFT JOIN handoffs USING(issue) WHERE original IS NULL)`)
      .get()
  ) return null;
  const post = d.prepare(
    `SELECT p.*,s.generation,s.rendering,r.account,r.guild,r.channel,r.thread
 FROM discord_posts p LEFT JOIN discord_post_sources s USING(operation)
 LEFT JOIN discord_routes r USING(issue) WHERE p.operation=?`,
  );
  let matched = 0;
  for (
    const row of q.prepare("SELECT * FROM operations WHERE target='discord'")
      .iterate()
  ) {
    const issue = Number(row.issue),
      id = Number(row.id),
      tries = Number(row.tries);
    const key = "Floorp/discord/" + issue + "/" + id;
    if (
      !Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(issue) ||
      issue < 1 ||
      !Number.isSafeInteger(tries) || tries < 0 || tries > 3 ||
      row.tries !== tries ||
      (tries === 0 || row.receipt !== null
        ? row.error !== null
        : row.error !== "not sent" && row.error !== "delivery uncertain") ||
      (row.withdrawn !== 0 && row.withdrawn !== 1) ||
      typeof row.generation !== "number" ||
      !Number.isSafeInteger(row.generation) || row.generation < 0
    ) return null;
    const p = post.get(key);
    const attempted = tries > 0 && row.error !== "not sent";
    if (!p) {
      if (row.receipt !== null) return null;
      // A crash before the adapter claim and a stale delivery DB are indistinguishable.
      if (attempted) result.missingClaims++;
      else if (row.withdrawn) result.withdrawnUnsent++;
      else result.pendingUnsent++;
      continue;
    }
    if (
      !attempted || p.issue !== issue || p.serial !== id ||
      (row.receipt !== null && row.receipt !== p.receipt) ||
      (p.dispatching !== 0 && (p.dispatching !== 1 || p.receipt !== null))
    ) return null;
    const t = threads.get(issue);
    const generation = Number(p.generation);
    if (
      p.generation !== null &&
      (!t || generation % 2 !== 1 || generation > t.generation ||
        (p.dispatching === 1 && generation !== t.generation))
    ) return null;
    const target = t && p.generation !== null
      ? {
        issue,
        account: t.account,
        channel: t.channel,
        thread: t.thread,
        generation,
        accountId: String(p.account),
        guildId: String(p.guild),
        channelId: String(p.channel),
        threadId: String(p.thread),
      }
      : null;
    if (
      !await matchesDiscordRecord(
        {
          id,
          issue,
          tries,
          target: "discord",
          event: String(row.event),
          payload: String(row.payload),
          generation: Number(row.generation),
          uncertain: row.receipt === null,
        },
        key,
        p.fingerprint,
        p.receipt,
        target,
        Number(p.rendering ?? currentRendering),
      )
    ) return null;
    matched++;
    if (!target) result.suppressed++;
    else if (p.receipt === null) {
      result.unconfirmed++;
      if (p.dispatching === 1) result.dispatching++;
      else result.lookupOnly++;
    } else result.confirmed++;
    if (p.receipt !== null && row.receipt === null) result.unapplied++;
  }
  return d.prepare("SELECT count(*) AS n FROM discord_posts").get()?.n ===
      matched
    ? result
    : null;
}
export function reviewDiscord(
  queue: Copy,
  delivery: Copy,
  source?: Copy,
  expected?: string,
) {
  queue = { ...queue };
  delivery = { ...delivery };
  if (source) source = { ...source };
  return inspectPair(queue, delivery, async (q, d) => {
    if (queue.digest !== delivery.digest && !separateDiscordLedgers(q, d)) {
      return null;
    }
    if (
      expected !== undefined &&
      (!source || !/^sha256:[a-f0-9]{64}$/.test(expected))
    ) return null;
    const changes = new Map<string, string>();
    const result = await compare(q, d, changes, source);
    if (!result) return null;
    const { checkpoint, expectedCandidate, measurementRecordPresent } =
      discordCheckpoint(
        q,
        d,
        source?.digest,
        changes,
      );
    if (
      (source && snapshotDigest(source.path) !== source.digest) ||
      (expected !== undefined && expected !== checkpoint)
    ) return null;
    return {
      summary: {
        ...result,
        checkpoint: source ? checkpoint : null,
        measurementRecordPresent,
        checkpointVerified: expected !== undefined,
      },
      expectedCandidate,
      actual: checkpoint,
    };
  });
}
export async function inspectDiscord(
  queue: Copy,
  delivery: Copy,
  source?: Copy,
  expected?: string,
) {
  return (await reviewDiscord(queue, delivery, source, expected))?.summary ??
    null;
}
if (import.meta.main) {
  const [
    path,
    digest,
    delivery,
    hash,
    inventoryPath,
    inventoryHash,
    checkpoint,
  ] = Deno.args;
  const summary = [4, 6, 7].includes(Deno.args.length)
    ? await inspectDiscord(
      { path, digest },
      { path: delivery, digest: hash },
      Deno.args.length >= 6
        ? { path: inventoryPath, digest: inventoryHash }
        : undefined,
      checkpoint,
    )
    : null;
  if (summary) console.log(JSON.stringify(summary));
  else {
    console.error("Discord snapshots unverified. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
