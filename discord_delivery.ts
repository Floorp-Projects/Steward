import { formalExpired, type FormalWindow } from "./formal_window.ts";
import { discordId as id } from "./discord_id.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { currentRendering, guidance } from "./discord_guidance.ts";
import {
  type AsyncAdapter,
  BeforeDispatch,
  type Lookup,
  NotSent,
  type Operation,
} from "./outbox.ts";
import type {
  DiscordDeliveryStore,
  DiscordTarget,
  Intent,
} from "./discord_delivery_store.ts";

type Options = {
  // Queue-only check. Never call remote providers or route resolution while
  // the Discord ledger holds its writer reservation.
  reservationCurrent?: (op: Readonly<Operation>) => boolean;
  verifyReply?: (
    op: Readonly<Operation>,
    target: DiscordTarget,
  ) => Promise<boolean>;
  verifyReview?: (
    op: Readonly<Operation>,
    retain: (window: FormalWindow) => void,
  ) => Promise<boolean>;
  request: (request: Request) => Promise<Response>;
  reviewed: (operationId: number) => DiscordTarget | null;
  canPublish: (op: Readonly<Operation>) => boolean;
  // A verified operator can locate an older message outside the recent window.
  // An ID alone never confirms a post. Its contents are independently checked.
  candidate?: (operationId: number) => string | undefined;
};
const api = "https://discord.com/api/v10";
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
function check(value: unknown): asserts value {
  if (!value) throw Error("Discord evidence unavailable");
}

// This is a public projection of Queue.log events, not an input text template.
// In particular, a failed QA emits both failure and result. Notify only once.
function notice(op: Operation, rendering: number) {
  const { job } = JSON.parse(op.payload);
  check(job?.issue === op.issue && job.hold !== "security");
  switch (op.event) {
    case "reply": {
      const { reply } = JSON.parse(op.payload);
      check(
        id(reply?.messageId) && typeof reply.answer === "string" &&
          reply.answer.length > 0 && reply.answer.length < 500,
      );
      return reply.answer as string;
    }
    case "opened":
    case "backlog":
      return job.stage === "queued" ? "着手待ちです。" : null;
    case "aging": {
      const { ageSeconds, thresholdSeconds } = JSON.parse(op.payload);
      check(
        job.stage !== "closed" && positive(thresholdSeconds) &&
          positive(ageSeconds) && ageSeconds >= thresholdSeconds,
      );
      return "受付から所定の期間を過ぎても未完了です。進捗の確認をお願いします。";
    }
    case "claimed":
      check(job.stage === "working");
      return "作業を開始しました。";
    case "qa":
      check(job.stage === "qa");
      return "QA の結果を待っています。";
    case "reporter":
      check(job.stage === "reporter");
      return "報告者からの回答を待っています。";
    case "result":
      if (job.stage !== "review") return null;
      check(!job.hold);
      return "検証が完了しました。レビューをお願いします。";
    case "failure":
      if (job.stage === "queued") return "再修正を待っています。";
      check(
        job.stage === "blocked" && ["limit", "unchanged"].includes(job.hold),
      );
      return job.hold === "limit"
        ? "試行上限に達しました。再開条件の確認をお願いします。"
        : "同じ条件で失敗が続いたため保留しました。確認をお願いします。";
    case "blocked":
      check(job.stage === "blocked");
      if (job.hold === "github-check") return null;
      if (job.hold === "spec") return "仕様の判断をお願いします。";
      if (
        rendering === 2 && (job.hold === "interrupted" || job.hold === "quota")
      ) return guidance(job);
      if (job.hold === "interrupted") return "緊急停止しました。";
      return "作業を保留しました。";
    case "closed":
    case "human-closed":
      check(job.stage === "closed");
      return "Issue はクローズされました。";
    case "reopened":
      if (JSON.parse(op.payload).priorClose === null) {
        return "再調査を待っています。";
      }
      return "Issue が再開されました。";
    case "human-reopened":
      return "Issue が再開されました。";
    case "resumed":
    case "review-change":
    case "reinvestigate":
      return job.stage === "queued" ? "再着手を待っています。" : null;
    case "handoff":
      return "人間への引き継ぎを受け付けました。";
    case "reopen-proposed":
      return "再開の判断をお願いします。";
    case "session":
    case "priority":
    case "expect":
    case "head":
    case "check-rerun":
    case "intake-reviewed":
      return null;
    default:
      throw Error("Unknown event");
  }
}

type Message = Intent & { content: string; nonce: string; replyTo?: string };
function route(t: DiscordTarget | null) {
  return t && JSON.stringify([
    t.issue,
    t.account,
    t.channel,
    t.thread,
    t.generation,
    t.accountId,
    t.guildId,
    t.channelId,
    t.threadId,
  ]);
}
async function digest(parts: unknown[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}
async function prepare(
  key: string,
  op: Operation,
  source: Options["reviewed"],
  rendering: number = currentRendering,
): Promise<Message | { suppressed: true; fingerprint: string }> {
  check(
    op.target === "discord" && positive(op.issue) && positive(op.id) &&
      key === "Floorp/discord/" + op.issue + "/" + op.id,
  );
  const text = notice(op, rendering);
  if (!text) {
    return {
      suppressed: true,
      fingerprint: await digest([key, op.event, op.payload]),
    };
  }
  const t = structuredClone(source(op.id));
  check(
    t && t.issue === op.issue && positive(t.generation) &&
      [t.accountId, t.guildId, t.channelId, t.threadId].every(id) &&
      new Set([t.accountId, t.guildId, t.channelId, t.threadId]).size === 4,
  );
  // The public nonce deliberately excludes private fields. The local binding
  // still covers the original operation and the exact destination.
  const nonce = (await digest([key, t.generation])).slice(0, 24);
  const fingerprint = await digest([key, op.event, op.payload, text, route(t)]);
  return {
    key,
    serial: op.id,
    replyTo: op.event === "reply"
      ? JSON.parse(op.payload).reply.messageId
      : undefined,
    target: t,
    fingerprint,
    nonce,
    content: "Floorp Steward (Bot) #" + op.issue + " · " + text + "\n`" +
      nonce + "`",
  };
}

async function json(send: Options["request"], path: string, body?: object) {
  return await beforeDeadline(performance.now() + 10000, async (signal) => {
    let res: Response | undefined;
    try {
      const req = new Request(api + path, {
        method: body ? "POST" : "GET",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: body && JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal,
      });
      res = await send(req);
      signal.throwIfAborted();
      check(
        res.status === 200 && !res.redirected &&
          (!res.url || res.url === req.url) &&
          /^application\/json(?:;|$)/i.test(
            res.headers.get("content-type") ?? "",
          ) && res.body,
      );
      let size = 0;
      const stream = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, destination) {
            size += chunk.byteLength;
            check(size <= 2 ** 20);
            destination.enqueue(chunk);
          },
        }),
        { signal },
      );
      return await new Response(stream).json();
    } finally {
      if (!res?.bodyUsed) void res?.body?.cancel().catch(() => {});
    }
  });
}

function matches(data: unknown, intent: Message): data is { id: string } {
  const m = data as {
    id?: string;
    channel_id?: string;
    guild_id?: string;
    edited_timestamp?: string | null;
    author?: { id: string; bot: boolean };
    content?: string;
    webhook_id?: unknown;
    nonce?: unknown;
    type?: number;
    message_reference?: { message_id?: string; channel_id?: string };
  };
  return id(m?.id) &&
    (m.guild_id === undefined || m.guild_id === intent.target.guildId) &&
    m.edited_timestamp == null &&
    (intent.replyTo
      ? (m.type === 19 && m.message_reference?.message_id === intent.replyTo &&
        (m.message_reference.channel_id === undefined ||
          m.message_reference.channel_id === intent.target.threadId))
      : m.type === 0) &&
    m.channel_id === intent.target.threadId &&
    m.author?.id === intent.target.accountId && m.author.bot === true &&
    m.webhook_id == null && m.content === intent.content &&
    (m.nonce == null || m.nonce === intent.nonce);
}

function validReceipt(
  receipt: unknown,
  serial: number,
  intent: Message | { suppressed: true },
) {
  if ("suppressed" in intent) return receipt === "discord/suppressed/" + serial;
  const prefix = "discord/" + intent.target.threadId + "/";
  return typeof receipt === "string" && receipt.startsWith(prefix) &&
    id(receipt.slice(prefix.length));
}

// Only existing, operator-approved threads are eligible. Never create channels,
// unarchive a thread, replay old replies, or transfer ownership here.
export function discordDelivery(
  store: DiscordDeliveryStore,
  {
    request,
    reviewed,
    canPublish,
    candidate,
    verifyReview,
    verifyReply,
    reservationCurrent,
  }: Options,
  other?: AsyncAdapter,
): AsyncAdapter {
  async function confirm(
    intent: Message,
    hint?: string,
    rendering: number | null = currentRendering,
  ) {
    check(store.matches(intent.target, false));
    const path = "/channels/" + intent.target.threadId + "/messages";
    if (!hint) {
      // No match in a bounded recent window is inconclusive.
      const page = await json(request, path + "?limit=100");
      check(Array.isArray(page) && page.length <= 100);
      const rows = page.filter((r) => matches(r, intent));
      check(rows.length === 1);
      hint = rows[0].id;
    }
    check(id(hint));
    const row = await json(request, path + "/" + hint);
    check(matches(row, intent) && row.id === hint);
    const receipt = "discord/" + intent.target.threadId + "/" + hint;
    check(store.confirm(intent, receipt, rendering));
    return receipt;
  }
  async function lookup(key: string, op: Operation): Promise<Lookup> {
    if (op.target !== "discord") {
      return other ? await other.lookup(key, op) : { kind: "unknown" };
    }
    try {
      const prior = store.get(key);
      check(
        prior && prior.issue === op.issue && prior.serial === op.id &&
          (prior.dispatching === 0 ||
            (prior.dispatching === 1 && prior.receipt === null)),
      );
      const saved = store.original(key);
      check(!saved || saved.rendering === 1 || saved.rendering === 2);
      const intent = await prepare(
        key,
        op,
        saved ? () => saved.target : reviewed,
        saved?.rendering ?? 1,
      );
      check(prior?.fingerprint === intent.fingerprint);
      if (typeof prior.receipt === "string") {
        check(
          validReceipt(prior.receipt, op.id, intent) &&
            (!("suppressed" in intent) || !saved),
        );
        return { kind: "confirmed", receipt: prior.receipt };
      }
      check(prior.receipt === null);
      check(!("suppressed" in intent));
      const bot = await json(request, "/users/@me");
      check(bot?.id === intent.target.accountId && bot.bot === true);
      const receipt = await confirm(
        intent,
        candidate?.(op.id),
        saved?.rendering ?? null,
      );
      return { kind: "confirmed", receipt };
    } catch {
      return { kind: "unknown" };
    }
  }
  return {
    lookup,
    async apply(key, input, recheck) {
      if (input.target !== "discord") {
        if (!other) throw new NotSent("Discord route required");
        return await other.apply(key, input, recheck);
      }
      const op = { ...input };
      if (store.get(key)) {
        const known = await lookup(key, op);
        if (known.kind === "confirmed") return known.receipt;
        throw Error("Discord reconciliation required");
      }
      let message: Message, path: string;
      let progress: number | undefined;
      let reviewWindow: FormalWindow | undefined;
      try {
        const intent = await prepare(key, op, reviewed);
        // Internal transitions do not generate public posts. Keep their local
        // completion distinct from a remote message receipt.
        if ("suppressed" in intent) {
          return store.suppress(key, op.issue, op.id, intent.fingerprint);
        }
        message = intent;
        const t = message.target;
        const current = () =>
          canPublish({ ...op }) === true &&
          route(reviewed(op.id)) === route(t) &&
          store.matches(t, true);
        check(current());
        const bot = await json(request, "/users/@me");
        check(bot?.id === t.accountId && bot.bot === true && current());
        path = "/channels/" + t.threadId;
        const channel = await json(request, path);
        if (recheck) await recheck();
        if (op.event === "reply") {
          // Capture before revalidating the answer. A second connection may
          // complete an inherited item even when the Issue revision is stable.
          if (JSON.parse(op.payload).reply.kind === "status") {
            progress = store.inheritedProgress(op.issue);
          }
          check(current() && await verifyReply?.({ ...op }, { ...t }) === true);
        }
        if (op.event === "result") {
          check(
            current() &&
              await verifyReview?.(
                  { ...op },
                  (window) => reviewWindow = window,
                ) === true,
          );
        }
        check(
          channel?.id === t.threadId && channel.parent_id === t.channelId &&
            channel.guild_id === t.guildId &&
            [10, 11, 12].includes(channel.type) &&
            channel.thread_metadata?.archived === false &&
            channel.thread_metadata.locked === false && current(),
        );
      } catch (error) {
        // No message claim exists on this path. An operator stop or an
        // invalidated reservation should not exhaust the publication budget.
        if (error instanceof BeforeDispatch) throw error;
        let enabled: boolean;
        try {
          enabled = canPublish({ ...op });
        } catch {
          throw new NotSent("Discord authorization unavailable");
        }
        if (!enabled) throw new BeforeDispatch("Discord dispatch interrupted");
        throw new NotSent("Discord publication withheld");
      }
      // The ownership check and claim share the same SQLite write lock.
      // No await or callback intervenes between committing the claim and dispatch.
      const replyPayload = op.event === "reply" ? op.payload : undefined;
      const assertReservation = () => {
        if (!reservationCurrent) return;
        try {
          if (reservationCurrent(op) === true) return;
        } catch { /* No queue evidence, so no dispatch. */ }
        throw new BeforeDispatch("Discord reservation changed");
      };
      if (
        !store.begin(
          message,
          progress,
          replyPayload,
          reviewWindow,
          assertReservation,
        )
      ) {
        if (store.get(key)) throw Error("Discord reconciliation required");
        if (reviewWindow && formalExpired(reviewWindow)) {
          throw new BeforeDispatch("Review evidence expired");
        }
        if (
          replyPayload !== undefined &&
          !store.currentReply(op.issue, replyPayload)
        ) throw new BeforeDispatch("Reply source changed");
        if (
          progress !== undefined &&
          store.inheritedProgress(op.issue) !== progress
        ) throw new BeforeDispatch("Inherited status changed");
        throw new NotSent("Discord route unavailable");
      }
      try {
        const result = await json(request, path + "/messages", {
          content: message.content,
          message_reference: message.replyTo
            ? { message_id: message.replyTo, fail_if_not_exists: true }
            : undefined,
          nonce: message.nonce,
          enforce_nonce: true,
          allowed_mentions: { parse: [], replied_user: false },
        });
        check(matches(result, message));
        return await confirm(message, result.id);
      } catch {
        store.uncertain(message);
        throw Error("Discord reconciliation required");
      }
    },
  };
}

// Offline comparison reuses the exact original public projection. Never
// expose rendered content or issue a request while inspecting a backup.
export async function matchesDiscordRecord(
  op: Operation,
  key: string,
  fingerprint: unknown,
  receipt: unknown,
  target: DiscordTarget | null,
  rendering: number,
) {
  if (rendering !== 1 && rendering !== 2) return false;
  const intent = await prepare(key, op, () => target, rendering);
  if (intent.fingerprint !== fingerprint) return false;
  if ("suppressed" in intent) {
    return !target && validReceipt(receipt, op.id, intent);
  }
  return receipt === null || validReceipt(receipt, op.id, intent);
}
// A user replying to a status must have the exact confirmed rendering in
// that thread. A matching message ID alone is insufficient.
export async function matchesStatusPost(
  store: DiscordDeliveryStore,
  op: Operation,
  target: DiscordTarget,
  id: string,
  rows: Record<string, unknown>[],
) {
  const key = "Floorp/discord/" + op.issue + "/" + op.id;
  const receipt = "discord/" + target.threadId + "/" + id;
  const saved = store.get(key), original = store.original(key);
  if (
    !original || !saved || saved.receipt !== receipt ||
    saved.issue !== op.issue ||
    saved.serial !== op.id || saved.dispatching !== 0 ||
    ![1, 2].includes(original.rendering) ||
    route(original.target) !== route(target)
  ) return false;
  const intent = await prepare(key, op, () => target, original.rendering);
  return !("suppressed" in intent) &&
    intent.fingerprint === saved.fingerprint &&
    rows.length === 2 &&
    rows.every((row) =>
      row.id === id && row.edited_timestamp === null &&
      (row.guild_id === undefined || row.guild_id === target.guildId) &&
      Array.isArray(row.attachments) && !row.attachments.length &&
      matches(row, intent)
    );
}
