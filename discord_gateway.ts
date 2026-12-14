import {
  discordId,
  type DiscordInbox,
  type DiscordInputs,
  type DiscordNotice,
  receiveDiscord,
} from "./discord_intake.ts";
import type { Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

type Binding = {
  accountId: string;
  guildId: string;
  // Captured at cutover. Replace the session on any ownership change.
  generations: ReadonlyMap<string, number>;
  signal: AbortSignal;
};
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const ignored = { kind: "ignored" } as const;
const stopped = { kind: "disconnected" } as const;

// One fresh authenticated connection per instance. Only its trusted transport
// supplies provenance. This layer neither authenticates nor resumes a socket.
// Consume dispatches in wire order without waiting on prior message lookups.
export function discordGateway(
  q: Queue,
  worker: Worker,
  inbox: DiscordInbox,
  inputs: DiscordInputs,
  binding: Binding,
) {
  const { accountId, guildId } = binding;
  const generations = new Map(binding.generations);
  const session = new AbortController();
  const signal = AbortSignal.any([binding.signal, session.signal]);
  const close = () => {
    session.abort();
    return stopped;
  };
  // Reserve independent capacity for the approved emergency channel.
  const normal = { active: 0, max: 8 }, emergency = { active: 0, max: 2 };
  let last: number | undefined;
  async function dispatch(
    source: "live" | "history" | "replay",
    value: unknown,
  ) {
    if (signal.aborted) return stopped;
    if (source !== "live") return ignored;
    if (!object(value) || value.op === 7 || value.op === 9) return close();
    if (value.op !== 0) return ignored;
    const { s, t, d } = value;
    if (
      typeof s !== "number" || !Number.isSafeInteger(s) || s < 0 ||
      typeof t !== "string" || !object(d)
    ) return close();
    if (last === undefined) {
      if (
        t !== "READY" || !discordId(accountId) || !discordId(guildId) ||
        !object(d.user) || d.user.bot !== true || d.user.id !== accountId
      ) return close();
      last = s;
      return { kind: "ready" } as const;
    }
    if (t === "READY" || t === "RESUMED") return close();
    if (s <= last) return close();
    last = s;
    const channelId = d.channel_id;
    if (d.guild_id !== guildId || !discordId(channelId)) return ignored;
    const generation = generations.get(channelId);
    if (
      generation === undefined || !Number.isSafeInteger(generation) ||
      generation < 0
    ) return ignored;
    const route = {
      accountId,
      guildId,
      channelId,
      generation,
      source: "live" as const,
    };
    const receive = (notice: DiscordNotice) =>
      receiveDiscord(q, worker, inbox, inputs, notice, signal);
    if (t === "MESSAGE_DELETE_BULK") {
      const ids = d.ids;
      if (
        !Array.isArray(ids) || !ids.length || ids.length > 100 ||
        !ids.every(discordId) || new Set(ids).size !== ids.length
      ) return close();
      const results = await Promise.all(
        ids.map((messageId) =>
          receive({ ...route, event: "delete", messageId })
        ),
      );
      return results.every((r) => r.kind === "withdrawn")
        ? { kind: "withdrawn" } as const
        : { kind: "unconfirmed" } as const;
    }
    if (!discordId(d.id)) return ignored;
    const messageId = d.id;
    if (t === "MESSAGE_UPDATE" || t === "MESSAGE_DELETE") {
      return await receive({
        ...route,
        messageId,
        event: t === "MESSAGE_UPDATE" ? "update" : "delete",
      });
    }
    if (
      t !== "MESSAGE_CREATE" || !object(d.author) || !discordId(d.author.id) ||
      d.author.id === accountId ||
      (d.author.bot !== undefined && d.author.bot !== false) ||
      (d.author.system !== undefined && d.author.system !== false) ||
      d.webhook_id != null || d.edited_timestamp !== null ||
      (d.type !== 0 && d.type !== 19)
    ) return ignored;
    // Never trust wire content, roles, attachments or revision as instructions.
    const notice = {
      ...route,
      messageId,
      event: "create" as const,
      actorId: d.author.id,
    };
    const lane = channelId === inputs.emergency?.channelId ? emergency : normal;
    if (lane.active >= lane.max) {
      // Fence the message as unconfirmed without waiting or replaying it.
      return await receiveDiscord(
        q,
        worker,
        inbox,
        inputs,
        notice,
        signal,
        "overloaded",
      );
    }
    lane.active++;
    try {
      return await receive(notice);
    } finally {
      lane.active--;
    }
  }
  return { dispatch, close };
}
