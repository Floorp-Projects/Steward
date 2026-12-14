import { DatabaseSync } from "node:sqlite";
import { type Copy, snapshotDigest, verified } from "./snapshot.ts";
import { readHandoff } from "./legacy_store.ts";
import { matchesDiscordRecord } from "./discord_delivery.ts";
import { currentRendering } from "./discord_guidance.ts";

// Read detached databases only. A consistent pair may still omit newer
// traffic, or a whole thread absent from both inventories.
async function compare(q: DatabaseSync, d: DatabaseSync) {
  const result = {
    releaseAllowed: false as const,
    threads: 0,
    steward: 0,
    reports: 0,
    pendingReplies: 0,
    pendingRequests: 0,
    confirmed: 0,
    suppressed: 0,
    unconfirmed: 0,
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
    !threads.size || d.prepare(`SELECT 1 WHERE
 (SELECT count(DISTINCT account) FROM handoffs)<>1 OR
 (SELECT count(DISTINCT account) FROM discord_routes)>1 OR
 EXISTS(SELECT 1 FROM legacy LEFT JOIN handoffs USING(issue) WHERE original IS NULL) OR
 EXISTS(SELECT 1 FROM inherited LEFT JOIN handoffs USING(issue) WHERE original IS NULL) OR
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
    const p = post.get(key);
    const attempted = tries > 0 && row.error !== "not sent";
    if (!p) {
      if (row.receipt !== null) return null;
      // A crash before the adapter claim and a stale delivery DB are indistinguishable.
      if (attempted) result.missingClaims++;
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
    else if (p.receipt === null) result.unconfirmed++;
    else result.confirmed++;
    if (p.receipt !== null && row.receipt === null) result.unapplied++;
  }
  return d.prepare("SELECT count(*) AS n FROM discord_posts").get()?.n ===
      matched
    ? result
    : null;
}
export async function inspectDiscord(queue: Copy, delivery: Copy) {
  const matches = () =>
    [queue, delivery].every((c) =>
      /^sha256:[a-f0-9]{64}$/.test(c.digest) &&
      snapshotDigest(c.path) === c.digest
    );
  try {
    if (!matches()) return null;
    const q = new DatabaseSync(queue.path, { readOnly: true });
    try {
      const d = new DatabaseSync(delivery.path, { readOnly: true });
      try {
        if (!verified(q) || !verified(d)) return null;
        const result = await compare(q, d);
        return matches() ? result : null;
      } finally {
        d.close();
      }
    } finally {
      q.close();
    }
  } catch {
    return null;
  }
}
if (import.meta.main) {
  const [path, digest, delivery, hash] = Deno.args;
  const summary = Deno.args.length === 4
    ? await inspectDiscord({ path, digest }, { path: delivery, digest: hash })
    : null;
  if (summary) console.log(JSON.stringify(summary));
  else {
    console.error("Discord snapshots unverified. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
