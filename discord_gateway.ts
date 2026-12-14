import {
  discordId,
  type DiscordInbox,
  type DiscordInputs,
  receiveDiscord,
} from "./discord_intake.ts";
import type { Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

export type DiscordBinding = {
  accountId: string;
  guildId: string;
  // Captured at cutover. Replace the session on any ownership change.
  generations: ReadonlyMap<string, number>;
  signal: AbortSignal;
};
export function sameEmergencyRoom(
  a: DiscordInputs["emergency"],
  b: DiscordInputs["emergency"],
) {
  return a?.accountId === b?.accountId && a?.guildId === b?.guildId &&
    a?.channelId === b?.channelId && a?.generation === b?.generation;
}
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
  binding: DiscordBinding,
  allowNormal: () => boolean = () => true,
) {
  const { accountId, guildId } = binding;
  const emergencyRoom = structuredClone(inputs.emergency);
  const unchanged = () => sameEmergencyRoom(emergencyRoom, inputs.emergency);
  const generations = new Map(binding.generations);
  const session = new AbortController();
  const signal = AbortSignal.any([binding.signal, session.signal]);
  const close = () => {
    session.abort();
    return stopped;
  };
  // Reserve independent capacity for the approved emergency channel.
  type Lookup = { channelId: string; messageId: string; stop: AbortController };
  const pool = (max: number) => ({ active: new Set<Lookup>(), max });
  const normal = pool(8), emergency = pool(2);
  // Release synchronously. Dispatch never waits for a preceding REST lookup,
  // including a request whose transport ignores cancellation.
  function cancel(channelId: string, messageId: string) {
    for (const { active } of [normal, emergency]) {
      for (const lookup of active) {
        if (lookup.channelId !== channelId || lookup.messageId !== messageId) {
          continue;
        }
        active.delete(lookup);
        lookup.stop.abort();
      }
    }
  }
  let last: number | undefined;
  async function dispatch(
    source: "live" | "history" | "replay",
    value: unknown,
    current?: () => boolean,
  ) {
    if (signal.aborted) return stopped;
    if (source !== "live") return ignored;
    if (!unchanged()) return close();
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
    const withdraw = (messageId: string, event: "delete" | "update") => {
      cancel(channelId, messageId);
      return receiveDiscord(q, worker, inbox, inputs, {
        ...route,
        messageId,
        event,
      }, signal);
    };
    if (t === "MESSAGE_DELETE_BULK") {
      const ids = d.ids;
      if (
        !Array.isArray(ids) || !ids.length || ids.length > 100 ||
        !ids.every(discordId) || new Set(ids).size !== ids.length
      ) return close();
      const results = await Promise.all(
        ids.map((messageId) => withdraw(messageId, "delete")),
      );
      return results.every((r) => r.kind === "withdrawn")
        ? { kind: "withdrawn" } as const
        : { kind: "unconfirmed" } as const;
    }
    if (!discordId(d.id)) return ignored;
    const messageId = d.id;
    if (t === "MESSAGE_UPDATE" || t === "MESSAGE_DELETE") {
      return await withdraw(
        messageId,
        t === "MESSAGE_UPDATE" ? "update" : "delete",
      );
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
    const urgent = sameEmergencyRoom(emergencyRoom, route);
    const lane = urgent ? emergency : normal;
    if ((!urgent && !allowNormal()) || lane.active.size >= lane.max) {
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
    const lookup = { channelId, messageId, stop: new AbortController() };
    lane.active.add(lookup);
    try {
      return await receiveDiscord(
        q,
        worker,
        inbox,
        inputs,
        notice,
        AbortSignal.any([signal, lookup.stop.signal]),
        { current: () => unchanged() && (current?.() ?? true) },
      );
    } finally {
      lane.active.delete(lookup);
    }
  }
  return { dispatch, close, signal, sequence: () => last };
}
