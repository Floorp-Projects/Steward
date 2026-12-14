const REPO = "Floorp-Projects/Floorp";

// Compare two independently prepared, pseudonymous inventories. No import or delivery.
type Reason =
  | "invalid"
  | "unsettled"
  | "duplicate"
  | "coverage"
  | "account"
  | "mismatch";
type Side = "legacy" | "candidate";
type Reference<T extends string> = { id: string; state: "pending" | T };
export type Thread = {
  channel: string;
  thread: string;
  reports: string[];
  requests: Reference<"done">[];
  replies: Reference<"handled">[];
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

function references<T extends string>(
  value: unknown,
  kind: string,
  terminal: T,
) {
  if (!Array.isArray(value)) return null;
  const refs: Reference<T>[] = [];
  for (const item of value) {
    if (
      !exact(item, ["id", "state"]) || !alias(item.id, kind) ||
      (item.state !== "pending" && item.state !== terminal)
    ) return null;
    refs.push({
      id: item.id,
      state: item.state === "pending" ? "pending" : terminal,
    });
  }
  return refs;
}

export function inventory(value: unknown, side: Side) {
  if (
    !exact(value, [
      "version",
      "repository",
      "account",
      "scope",
      "delivery",
      "threads",
    ]) ||
    value.version !== 2 || value.repository !== REPO ||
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
        "reports",
        "requests",
        "replies",
      ])
    ) {
      return hold("invalid", side, row);
    }
    if (item.owner !== "legacy") return hold("unsettled", side, row);
    const { issue, channel, thread } = item;
    const requests = references(item.requests, "request", "done");
    const replies = references(item.replies, "reply", "handled");
    if (
      typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 ||
      !alias(channel, "channel") || !alias(thread, "thread") ||
      !Array.isArray(item.reports) || !requests || !replies
    ) return hold("invalid", side, row);
    if (threads.has(issue)) return hold("duplicate", side, row);
    const reports: string[] = [];
    for (const report of item.reports) {
      if (!alias(report, "report")) return hold("invalid", side, row);
      reports.push(report);
    }
    for (
      const ref of [
        thread,
        ...reports,
        ...requests.map((r) => r.id),
        ...replies.map((r) => r.id),
      ]
    ) {
      if (seen.has(ref)) return hold("duplicate", side, row);
      seen.add(ref);
    }
    // Canonicalize unordered references on copies. Reply order is significant.
    reports.sort();
    requests.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    threads.set(issue, { channel, thread, reports, requests, replies });
  }
  return { ok: true, account: value.account, threads } as const;
}

export function matchMigration(legacy: unknown, candidate: unknown) {
  const source = inventory(legacy, "legacy");
  if (!source.ok) return source;
  const target = inventory(candidate, "candidate");
  if (!target.ok) return target;
  if (source.account !== target.account) return hold("account", "candidate");
  if (source.threads.size !== target.threads.size) {
    return hold("coverage", "candidate");
  }

  let row = 0;
  for (const [issue, a] of source.threads) {
    row++;
    const b = target.threads.get(issue);
    if (!b) return hold("coverage", "legacy", row);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      return hold("mismatch", "legacy", row);
    }
  }
  return source;
}

export function previewMigration(legacy: unknown, candidate: unknown) {
  const result = matchMigration(legacy, candidate);
  if (!result.ok) return result;
  let reports = 0, requests = 0, pending = 0, replies = 0, pendingReplies = 0;
  for (const row of result.threads.values()) {
    reports += row.reports.length;
    requests += row.requests.length;
    pending += row.requests.filter((r) => r.state === "pending").length;
    replies += row.replies.length;
    pendingReplies += row.replies.filter((r) => r.state === "pending").length;
  }
  return {
    ok: true,
    threads: result.threads.size,
    reports,
    requests,
    pending,
    replies,
    pendingReplies,
  } as const;
}

// Reuse the import contract for a persisted row before overlaying progress.
export function restoredThread(
  issue: number,
  account: unknown,
  original: unknown,
) {
  if (typeof original !== "string") return null;
  let value;
  try {
    value = JSON.parse(original);
  } catch {
    return null;
  }
  const result = inventory({
    version: 2,
    repository: REPO,
    account,
    scope: "confirmed",
    delivery: "settled",
    threads: [{ ...value, issue, owner: "legacy" }],
  }, "legacy");
  if (!result.ok) return null;
  const thread = result.threads.get(issue);
  return thread && JSON.stringify(thread) === original ? thread : null;
}
