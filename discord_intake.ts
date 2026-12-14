import { discordId } from "./discord_id.ts";
import { matchesStatusPost } from "./discord_delivery.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { createHash } from "node:crypto";
import { BeforeDispatch, type Operation } from "./outbox.ts";
import { discord, parse } from "./controls.ts";
import type { DiscordTarget } from "./discord_delivery_store.ts";
import { DiscordInbox, type Envelope } from "./discord_inbox.ts";
import {
  discordThread,
  prompts,
  reviewAction,
  statusText,
} from "./discord_thread.ts";
import type { Queue } from "./queue.ts";
import { readWebhookBody } from "./webhook_body.ts";
import type { Worker } from "./worker.ts";

export { DiscordInbox };
// Supplied by the trusted live gateway, never parsed from message text or
// replayed from history. generation and reviewedRevision belong to the local
// operator binding and an explicitly reviewed case version, respectively.
export type DiscordNotice = Envelope & {
  source: "live" | "history";
  event: "create" | "update" | "delete";
  actorId?: string;
  reviewedRevision?: number;
};
type EmergencyRoom = Pick<
  Envelope,
  "accountId" | "guildId" | "channelId" | "generation"
>;
export type DiscordInputs = {
  respond?: boolean;
  // Enable only when replies include both original status observations.
  confirmStatusReplies?: boolean;
  request: (req: Request) => Promise<Response>;
  directory: () => Parameters<typeof discordThread>[3];
  target: (threadId: string) => DiscordTarget | null;
  // Independently approved control room. Only emergency stop is available
  // there; it does not require a functioning case-thread inventory.
  emergency?: EmergencyRoom;
  timeoutMs: number;
};
type Result = ReturnType<typeof discordThread> | {
  kind: "clarify";
  text: string;
} | {
  kind: "duplicate" | "withdrawn" | "unconfirmed";
};
const api = "https://discord.com/api/v10";
export { discordId };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Discord intake unavailable");
}
function object(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function get(path: string, input: DiscordInputs, signal: AbortSignal) {
  signal.throwIfAborted();
  const req = new Request(api + path, {
    signal,
    headers: { accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
  });
  const res = await input.request(req);
  try {
    check(
      !signal.aborted && !res.redirected && (!res.url || res.url === req.url) &&
        res.status === 200 && res.body &&
        /^application\/json(?:;|$)/i.test(
          res.headers.get("content-type") ?? "",
        ),
    );
    // Local body reader only. The injected transport receives GETs exclusively.
    const bytes = await readWebhookBody(
      new Request(req.url, { method: "POST", signal, body: res.body }),
      input.timeoutMs,
    );
    check(typeof bytes !== "number");
    return object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } finally {
    if (!res.bodyUsed) void res.body?.cancel().catch(() => {});
  }
}
function person(value: unknown, actor: string) {
  const user = object(value);
  check(
    user.id === actor && (user.bot === undefined || user.bot === false) &&
      (user.system === undefined || user.system === false),
  );
}
class EditedMessage extends Error {}
function message(
  row: Record<string, unknown>,
  n: DiscordNotice,
  actor: string,
) {
  person(row.author, actor);
  check(
    row.id === n.messageId && row.channel_id === n.channelId &&
      (row.guild_id === undefined || row.guild_id === n.guildId) &&
      (row.type === 0 || row.type === 19) &&
      row.webhook_id == null && typeof row.content === "string" &&
      Array.isArray(row.attachments),
  );
  if (
    typeof row.edited_timestamp === "string" &&
    Number.isFinite(Date.parse(row.edited_timestamp))
  ) throw new EditedMessage();
  check(row.edited_timestamp === null);
  const attachments = row.attachments.map((a) => {
    const ref = object(a).id;
    check(discordId(ref));
    return ref;
  });
  check(new Set(attachments).size === attachments.length);
  return { text: row.content, attachments };
}
function sameRoute(a: DiscordTarget, b: DiscordTarget | null) {
  return !!b && a.issue === b.issue && a.account === b.account &&
    a.channel === b.channel && a.thread === b.thread &&
    a.accountId === b.accountId &&
    a.guildId === b.guildId && a.channelId === b.channelId &&
    a.threadId === b.threadId &&
    a.generation === b.generation;
}

async function read(
  n: DiscordNotice,
  actor: string,
  input: DiscordInputs,
  target: DiscordTarget | null,
  signal: AbortSignal,
) {
  const channel = "/channels/" + n.channelId;
  const path = channel + "/messages/" + n.messageId;
  const [bot, first] = await Promise.all([
    get("/users/@me", input, signal),
    get(path, input, signal),
  ]);
  check(bot.id === n.accountId && bot.bot === true);
  const original = message(first, n, actor);
  // Re-read alongside the current role and channel, after the initial message.
  const [room, member, latest] = await Promise.all([
    get(channel, input, signal),
    get("/guilds/" + n.guildId + "/members/" + actor, input, signal),
    get(path, input, signal),
  ]);
  check(room.id === n.channelId && room.guild_id === n.guildId);
  if (target) {
    const metadata = object(room.thread_metadata);
    check(
      room.parent_id === target.channelId &&
        typeof room.type === "number" && [10, 11, 12].includes(room.type) &&
        metadata.archived === false && metadata.locked === false,
    );
  } else check(room.type === 0);
  person(member.user, actor);
  check(
    Array.isArray(member.roles) && member.roles.every(discordId) &&
      new Set(member.roles).size === member.roles.length &&
      member.pending !== true,
  );
  const current = message(latest, n, actor);
  check(
    current.text === original.text &&
      JSON.stringify(current.attachments) ===
        JSON.stringify(original.attachments),
  );
  return { ...current, roles: member.roles, observations: [first, latest] };
}

async function statusReview(
  q: Queue,
  inbox: DiscordInbox,
  inputs: DiscordInputs,
  target: DiscordTarget,
  actor: string,
  observations: Record<string, unknown>[],
) {
  const posts: Record<string, unknown>[] = [];
  for (const row of observations) {
    if (row.type !== 19 || !row.message_reference || !row.referenced_message) {
      return;
    }
    const ref = object(row.message_reference),
      post = object(row.referenced_message);
    if (
      !discordId(ref.message_id) || ref.message_id !== post.id ||
      (ref.type !== undefined && ref.type !== 0) ||
      (ref.channel_id !== undefined && ref.channel_id !== target.threadId) ||
      (ref.guild_id !== undefined && ref.guild_id !== target.guildId)
    ) return;
    posts.push(post);
  }
  const id = posts[0].id;
  if (!discordId(id) || posts[1].id !== id) return;
  const receipt = "discord/" + target.threadId + "/" + id;
  const op = q.outbox.confirmedDiscordReply(target.issue, receipt);
  if (!op) return;
  const reply: ThreadReply = JSON.parse(op.payload).reply;
  if (
    reply.kind !== "status" || reply.actorId !== actor ||
    !await matchesStatusPost(inbox.delivery, op, target, id, posts)
  ) return;
  return () => {
    const current = q.outbox.confirmedDiscordReply(target.issue, receipt);
    if (
      inputs.confirmStatusReplies === true &&
      inbox.outcome({ ...reply, messageId: id }) === undefined &&
      current?.id === op.id && current.payload === op.payload &&
      replyCurrent(q, op, target, { inbox, inputs })
    ) return reply.revision;
  };
}

// Bound the complete observation, including the local role directory. A
// synchronous directory may return after the deadline before timers fire.
async function authorizedRead(
  n: DiscordNotice,
  actor: string,
  inputs: DiscordInputs,
  target: DiscordTarget | null,
  signal: AbortSignal,
  expires: number,
  context?: { q: Queue; inbox: DiscordInbox },
) {
  const cleanup = new AbortController();
  try {
    return await beforeDeadline(expires, async (stop) => {
      const value = await read(n, actor, inputs, target, stop);
      stop.throwIfAborted();
      const review =
        context && target && inputs.confirmStatusReplies === true &&
          !value.attachments.length &&
          reviewAction(value.text.trim())
          ? await statusReview(
            context.q,
            context.inbox,
            inputs,
            target,
            actor,
            value.observations,
          )
          : undefined;
      stop.throwIfAborted();
      const directory = inputs.directory();
      const user = discord(
        actor,
        value.roles,
        directory.users,
        directory.groups,
      );
      return {
        text: value.text,
        attachments: value.attachments,
        roles: value.roles,
        directory,
        user,
        review,
      };
    }, AbortSignal.any([signal, cleanup.signal]));
  } finally {
    cleanup.abort();
  }
}
type IntakeGuard = "overloaded" | { current?: () => boolean };
export async function receiveDiscord(
  q: Queue,
  worker: Worker,
  inbox: DiscordInbox,
  options: DiscordInputs,
  notice: DiscordNotice,
  signal: AbortSignal,
  guard?: IntakeGuard,
): Promise<Result> {
  try {
    return await handle(q, worker, inbox, options, notice, signal, guard);
  } catch {
    return { kind: "unconfirmed" };
  }
}
async function handle(
  q: Queue,
  worker: Worker,
  inbox: DiscordInbox,
  options: DiscordInputs,
  notice: DiscordNotice,
  signal: AbortSignal,
  guard?: IntakeGuard,
): Promise<Result> {
  const n = { ...notice };
  const denied = { kind: "denied" } as const;
  const unavailable = { kind: "unconfirmed" } as const;
  if (
    n.source !== "live" ||
    ![n.messageId, n.accountId, n.guildId, n.channelId].every(discordId) ||
    !Number.isSafeInteger(n.generation) || n.generation < 0 || signal.aborted
  ) return denied;
  const emergency = () =>
    options.emergency?.accountId === n.accountId &&
    options.emergency.guildId === n.guildId &&
    options.emergency.channelId === n.channelId &&
    options.emergency.generation === n.generation;
  const target = emergency()
    ? null
    : structuredClone(options.target(n.channelId));
  const route = () =>
    target
      ? target.accountId === n.accountId && target.guildId === n.guildId &&
        target.threadId === n.channelId && target.generation === n.generation &&
        discordId(target.channelId) && Number.isSafeInteger(target.issue) &&
        target.issue > 0 &&
        sameRoute(target, options.target(n.channelId)) && inbox.matches(target)
      : emergency();
  if (!route()) return denied;
  if (n.event === "update" || n.event === "delete") {
    inbox.withdraw(n);
    return { kind: "withdrawn" };
  }
  const actor = n.actorId;
  if (
    n.event !== "create" || !discordId(actor) || actor === n.accountId ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 ||
    options.timeoutMs > 2147483647
  ) return denied;
  const revision = target ? q.revision(target.issue) : undefined,
    mode = q.modeRevision();
  if (!inbox.claim(n, target?.issue)) return { kind: "duplicate" };
  if (guard === "overloaded") {
    inbox.finish(n, "unconfirmed");
    return unavailable;
  }
  const expires = performance.now() + options.timeoutMs;
  // A synchronous lookup may outlast the socket deadline before its timer runs.
  const live = () =>
    !signal.aborted && (guard?.current?.() ?? true) &&
    performance.now() < expires;
  let receipt: ReturnType<DiscordInbox["startCommand"]>;
  try {
    const { roles, text, attachments, directory, user, review } =
      await authorizedRead(
        n,
        actor,
        options,
        target,
        signal,
        expires,
        { q, inbox },
      );
    check(route() && live());
    const command = attachments.length ? null : parse(text);
    if (
      !user || (!target && command?.action !== "emergency") ||
      (attachments.length && !user.grants.includes("view"))
    ) {
      inbox.finish(n, "denied");
      return denied;
    }
    const reviewedRevision = n.reviewedRevision ??
      (user.grants.includes("view") ? review?.() : undefined);
    // A permitted action without a reviewed revision prompts for clarification.
    // A forbidden action still goes through the audited denial path.
    const action = attachments.length ? null : reviewAction(text.trim());
    const needsDecision = (command && command.action !== "view") ||
      (action &&
        (reviewedRevision !== undefined || !user.grants.includes(action)));
    check(route() && live());
    if (target && user.grants.length) {
      check(inbox.delivery.bindIncoming(target));
      check(route() && live());
    }
    if (needsDecision) {
      receipt = inbox.startCommand(n, target?.issue);
      check(receipt);
    }
    // Read-only requests leave no applying marker if this process stops.
    // The inbox rechecks ownership when saving the answer and reservation.
    check(live());
    const result = discordThread(q, worker, inbox.delivery.threads, directory, {
      source: "live",
      receipt,
      requireReceipt: true,
      messageId: n.messageId,
      id: actor,
      roles,
      // A command in a caption is never permission to act on an attachment.
      text: attachments.length ? "" : text,
      observedRevision: command?.action === "priority" ? revision : mode,
      context: target
        ? {
          account: target.account,
          issue: target.issue,
          channel: target.channel,
          thread: target.thread,
          generation: target.generation,
          revision: reviewedRevision,
        }
        : undefined,
    });
    if (target && (result.kind === "clarify" || result.kind === "status")) {
      const response = attachments.length
        ? { kind: "clarify" as const, text: prompts.attachments }
        : result;
      if (
        options.respond === true && user.grants.includes("view") && route() &&
        q.mode() !== "emergency"
      ) {
        const { issue } = target;
        const reply: ThreadReply = {
          source: "live",
          event: "create",
          actorId: actor,
          messageId: n.messageId,
          accountId: n.accountId,
          guildId: n.guildId,
          channelId: n.channelId,
          generation: n.generation,
          revision: result.kind === "status"
            ? result.revision
            : q.revision(issue),
          digest: sourceDigest(text, attachments),
          kind: response.kind,
          consult: result.kind === "status" && result.consult,
          answer: response.text,
        };
        check(live());
        if (
          !inbox.finish(n, result.kind, attachments, {
            issue,
            payload: JSON.stringify({ job: { issue }, reply }),
          })
        ) return unavailable;
        inbox.flushReplies(q);
        if (inbox.hasStagedReplies(n.messageId)) return unavailable;
      } else if (!inbox.finish(n, result.kind, attachments)) return unavailable;
      return response;
    }
    if (!inbox.finish(n, result.kind, attachments)) return unavailable;
    return result;
  } catch {
    // A host interruption can throw after the queue transaction committed.
    // If the result cannot be read, keep the applying fence intact.
    const decision = receipt && q.discordDecision(receipt);
    inbox.finish(n, decision ?? "unconfirmed");
    return unavailable;
  }
}

type ThreadReply = DiscordNotice & {
  actorId: string;
  revision: number;
  digest: string;
  kind: "status" | "clarify";
  consult?: boolean;
  answer: string;
};
export type ReplyPolicy = { inbox: DiscordInbox; inputs: DiscordInputs };
function sourceDigest(text: string, attachments: string[]) {
  return createHash("sha256").update(JSON.stringify([text, attachments]))
    .digest("hex");
}
// The persisted answer is generated by discordThread. Never use supplied
// message text as a command on the verification pass.
export function replySuperseded(
  q: Queue,
  op: Readonly<Operation>,
  policy: ReplyPolicy,
) {
  const n: ThreadReply = JSON.parse(op.payload).reply;
  const { inbox } = policy;
  const stored = inbox.outcome(n);
  if (
    (stored === "status" || stored === "clarify") &&
    !inbox.delivery.currentReply(op.issue, op.payload)
  ) return false;
  const thread = inbox.delivery.threads.get(op.issue);
  if (
    stored === "withdrawn" || stored === "reviewed" ||
    (thread && thread.generation > n.generation)
  ) return true;
  if (!thread || stored !== n.kind || q.github.get(op.issue)) return false;
  if (n.revision !== q.revision(op.issue)) return true;
  const text = statusText(
    q,
    inbox.delivery.threads,
    op.issue,
    n.consult === true,
  );
  return n.kind === "status" && !!text && text !== n.answer;
}
export function replyCurrent(
  q: Queue,
  op: Readonly<Operation>,
  target: DiscordTarget,
  policy: ReplyPolicy,
) {
  const { inbox, inputs } = policy;
  const n: ThreadReply = JSON.parse(op.payload).reply;
  if (
    !inputs.respond || !discordId(n.messageId) || !discordId(n.actorId) ||
    n.channelId !== target.threadId ||
    n.guildId !== target.guildId || n.accountId !== target.accountId ||
    n.generation !== target.generation ||
    target.issue !== op.issue ||
    !sameRoute(target, inputs.target(n.channelId)) || !inbox.matches(target) ||
    !inbox.delivery.currentReply(op.issue, op.payload) ||
    n.revision !== q.revision(op.issue)
  ) return false;
  const current = statusText(
    q,
    inbox.delivery.threads,
    op.issue,
    n.consult === true,
  );
  return !!current &&
    (n.kind === "status" ? n.answer === current : n.kind === "clarify" &&
      Object.values<string>(prompts).includes(n.answer));
}

export async function verifyReply(
  q: Queue,
  op: Readonly<Operation>,
  target: DiscordTarget,
  policy: ReplyPolicy,
  signal: AbortSignal,
) {
  const { inputs } = policy;
  const n: ThreadReply = JSON.parse(op.payload).reply;
  if (!replyCurrent(q, op, target, policy)) return false;
  check(
    Number.isInteger(inputs.timeoutMs) && inputs.timeoutMs > 0 &&
      inputs.timeoutMs <= 2147483647,
  );
  const expires = performance.now() + inputs.timeoutMs;
  const current = () => !signal.aborted && performance.now() < expires;
  try {
    const value = await authorizedRead(
      n,
      n.actorId,
      inputs,
      target,
      signal,
      expires,
    );
    const { user } = value;
    check(current());
    const permitted = user?.grants.includes("view") &&
      sourceDigest(value.text, value.attachments) === n.digest;
    check(current());
    if (!permitted) {
      q.outbox.withdrawReply(op);
      return false;
    }
    const allowed = replyCurrent(q, op, target, policy);
    check(current());
    return allowed;
  } catch (error) {
    if (!current()) throw new BeforeDispatch("Reply observation expired");
    // Only retire a positively identified edit. Missing responses and malformed
    // records cannot establish a change to the original message.
    if (!(error instanceof EditedMessage)) throw error;
    policy.inbox.withdraw(n);
    q.outbox.withdrawReply(op);
    return false;
  }
}
