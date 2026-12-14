import { discordId } from "./discord_id.ts";
import { reviewDiscord } from "./discord_snapshot.ts";
import { type Copy, inspectPair, snapshotDigest } from "./snapshot.ts";

// One independently recorded (after, through] interval, one channel and owner.
// Only ordered IDs; neither this input nor its results can enter dispatch.
function windowIds(copy: Copy) {
  if (
    Deno.lstatSync(copy.path).size > 4 * 1024 * 1024 ||
    snapshotDigest(copy.path) !== copy.digest
  ) return null;
  const data: unknown = JSON.parse(Deno.readTextFileSync(copy.path));
  if (!Array.isArray(data) || data.length !== 7) return null;
  const [account, guild, channel, generation, after, through, messages] = data;
  if (
    ![account, guild, channel, after, through].every(discordId) ||
    !Number.isSafeInteger(generation) || generation < 0 ||
    BigInt(after) >= BigInt(through) ||
    !Array.isArray(messages) || messages.length > 100000
  ) return null;
  let previous = BigInt(after);
  const upper = BigInt(through), ids = new Set<string>();
  for (const id of messages) {
    if (!discordId(id) || BigInt(id) <= previous || BigInt(id) > upper) {
      return null;
    }
    previous = BigInt(id);
    ids.add(id);
  }
  return {
    account,
    guild,
    channel,
    generation,
    lower: BigInt(after),
    upper,
    ids,
  };
}

export async function inspectGap(queue: Copy, delivery: Copy, history: Copy) {
  const q = { ...queue }, d = { ...delivery }, h = { ...history };
  if (!(await reviewDiscord(q, d))?.summary.inbox) return null;
  return inspectPair(q, d, (_, db) => {
    const w = windowIds(h);
    if (!w) return null;
    let known = false;
    const counts = {
      matched: 0,
      unresolved: 0,
      conflicts: 0,
      absent: 0,
      localOnly: 0,
    };
    // Use BigInt: unsigned message IDs may overflow a SQLite INTEGER.
    for (
      const row of db.prepare(
        "SELECT message,account,guild,channel,generation,outcome FROM discord_incoming",
      ).iterate()
    ) {
      const id = String(row.message);
      const route = row.account === w.account && row.guild === w.guild &&
        row.channel === w.channel && row.generation === w.generation;
      known ||= route;
      const value = BigInt(id);
      if (value <= w.lower || value > w.upper) continue;
      if (!w.ids.delete(id)) {
        if (route) counts.localOnly++;
      } else if (!route) counts.conflicts++;
      else if (
        ["checking", "applying", "unconfirmed", "withdrawn"].includes(
          String(row.outcome),
        )
      ) counts.unresolved++;
      else counts.matched++;
    }
    // An empty interval for an unseen binding proves nothing.
    if (!known && !w.ids.size && !counts.conflicts) return null;
    counts.absent = w.ids.size;
    return snapshotDigest(h.path) === h.digest ? counts : null;
  });
}

if (import.meta.main) {
  const copy = (n: number) => ({
    path: Deno.args[n],
    digest: Deno.args[n + 1],
  });
  const result = Deno.args.length === 6
    ? await inspectGap(copy(0), copy(2), copy(4))
    : null;
  if (!result) {
    console.error("Discord interval unverified.");
    Deno.exitCode = 1;
  } else {
    console.log(JSON.stringify(result));
    if (
      result.unresolved || result.conflicts || result.absent || result.localOnly
    ) Deno.exitCode = 2;
  }
}
