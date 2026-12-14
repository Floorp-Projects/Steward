import { REPO } from "./queue.ts";

// Compare two independently prepared, pseudonymous inventories. No import or delivery.
type Reason =
  | "invalid"
  | "unsettled"
  | "duplicate"
  | "coverage"
  | "account"
  | "mismatch";
type Side = "legacy" | "candidate";
type Thread = {
  channel: string;
  thread: string;
  report: string;
  request: string;
  state: "pending" | "done";
  replies: string[];
};

function hold(reason: Reason, side: Side, row?: number) {
  return { ok: false, reason, side, row } as const;
}

function exact(
  value: unknown,
  fields: string[],
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key));
}

function alias(value: unknown, kind: string): value is string {
  return typeof value === "string" &&
    new RegExp("^" + kind + "-[1-9][0-9]{0,5}$").test(value);
}

function inventory(value: unknown, side: Side) {
  if (
    !exact(value, [
      "version",
      "repository",
      "account",
      "scope",
      "delivery",
      "threads",
    ]) ||
    value.version !== 1 || value.repository !== REPO ||
    !alias(value.account, "bot") ||
    !Array.isArray(value.threads) || !value.threads.length
  ) return hold("invalid", side);
  if (value.scope !== "confirmed" || value.delivery !== "settled") {
    return hold("unsettled", side);
  }

  const threads = new Map<number, Thread>();
  const seen = new Set<string>();
  for (const [i, item] of value.threads.entries()) {
    const row = i + 1;
    if (
      !exact(item, [
        "issue",
        "channel",
        "thread",
        "owner",
        "report",
        "request",
        "state",
        "replies",
      ])
    ) {
      return hold("invalid", side, row);
    }
    if (item.owner !== "legacy") return hold("unsettled", side, row);
    const { issue, channel, thread, report, request, state, replies } = item;
    if (
      typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 ||
      !alias(channel, "channel") || !alias(thread, "thread") ||
      !alias(report, "report") || !alias(request, "request") ||
      (state !== "pending" && state !== "done") || !Array.isArray(replies)
    ) return hold("invalid", side, row);
    if (threads.has(issue)) return hold("duplicate", side, row);
    for (const reply of replies) {
      if (!alias(reply, "reply")) return hold("invalid", side, row);
    }
    for (const ref of [thread, report, request, ...replies]) {
      if (seen.has(ref)) return hold("duplicate", side, row);
      seen.add(ref);
    }
    threads.set(issue, { channel, thread, report, request, state, replies });
  }
  return { ok: true, account: value.account, threads } as const;
}

export function previewMigration(legacy: unknown, candidate: unknown) {
  const source = inventory(legacy, "legacy");
  if (!source.ok) return source;
  const target = inventory(candidate, "candidate");
  if (!target.ok) return target;
  if (source.account !== target.account) return hold("account", "candidate");
  if (source.threads.size !== target.threads.size) {
    return hold("coverage", "candidate");
  }

  let row = 0, replies = 0, pending = 0;
  for (const [issue, a] of source.threads) {
    row++;
    const b = target.threads.get(issue);
    if (!b) return hold("coverage", "legacy", row);
    if (
      a.channel !== b.channel || a.thread !== b.thread ||
      a.report !== b.report || a.request !== b.request || a.state !== b.state ||
      a.replies.length !== b.replies.length ||
      a.replies.some((reply, i) => reply !== b.replies[i])
    ) return hold("mismatch", "legacy", row);
    replies += a.replies.length;
    if (a.state === "pending") pending++;
  }
  return { ok: true, threads: source.threads.size, replies, pending } as const;
}
