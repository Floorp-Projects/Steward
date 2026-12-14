import type { Job, Queue } from "./queue.ts";
import { metrics } from "./metrics.ts";
import type { Limits, Worker } from "./worker.ts";
type Action =
  | "pause"
  | "resume"
  | "emergency"
  | "priority"
  | "handoff"
  | "reinvestigate"
  | "decision"
  | "view";
type Principal = { id: string; grants: readonly Action[] };
type Directory = ReadonlyMap<string, readonly Action[]>;
// Accept only claims returned by the configured OIDC verifier.
export function google(
  c: {
    iss: string;
    aud: string;
    exp: number;
    hd: string;
    email_verified: boolean;
    sub: string;
  },
  audience: string,
  dir: Directory,
): Principal | null {
  if (
    !c.sub || c.iss !== "https://accounts.google.com" || !audience ||
    c.aud !== audience || !(c.exp > Date.now() / 1000) ||
    c.hd !== "floorp.app" || c.email_verified !== true
  ) return null;
  return { id: "google/" + c.sub, grants: dir.get(c.sub) ?? [] };
}
export function discord(
  id: string,
  roles: string[],
  users: Directory,
  groups: Directory,
): Principal | null {
  const allow = users.get(id);
  if (!allow) return null;
  return {
    id: "discord/" + id,
    grants: allow.filter((a) => roles.some((r) => groups.get(r)?.includes(a))),
  };
}
export type Command = { action: "pause" | "resume" | "emergency" | "view" } | {
  action: "priority";
  issue: number;
  priority: number;
} | {
  action: "handoff" | "reinvestigate";
  issue: number;
  revision: number;
} | {
  action: "decision";
  issue: number;
  changeId: string;
  reason: string;
  expected?: Pick<Job, "attempt" | "hold" | "reason">;
};
export function parse(text: string): Command | null {
  const m = /^(?:\/priority|優先度) #(\d+) ([0-4])$/.exec(text.trim());
  if (m) return { action: "priority", issue: +m[1], priority: +m[2] };
  switch (text.trim()) {
    case "/status":
    case "状況を教えて":
      return { action: "view" };
    case "/pause":
    case "一時停止して":
      return { action: "pause" };
    case "/resume":
    case "再開して":
      return { action: "resume" };
    case "/emergency":
      return { action: "emergency" };
    default:
      return null;
  }
}
type Sample = { generation: string; usage: Limits; limits: Limits };
function measure(
  active: { issue: number; attempt: number } | undefined,
  sample?: Sample,
) {
  if (
    !active || !sample ||
    sample.generation !== active.issue + "/" + active.attempt
  ) return null;
  const select = ({ cpu, memoryMiB, diskMiB, seconds }: Limits) => ({
    cpu,
    memoryMiB,
    diskMiB,
    seconds,
  });
  const usage = select(sample.usage), limits = select(sample.limits);
  if (
    !Object.values(usage).every((n) => Number.isFinite(n) && n >= 0) ||
    !Object.values(limits).every((n) => Number.isFinite(n) && n > 0)
  ) return null;
  return { issue: active.issue, usage, limits };
}
export function snapshot(q: Queue, user: Principal, sample?: Sample) {
  if (!user.grants.includes("view")) throw Error("Forbidden");
  const sessions = q.sessions();
  const jobs = q.list().filter((j) => j.hold !== "security").map((j) => ({
    issue: j.issue,
    stage: j.stage,
    stopping: j.stage === "working" && !!q.stopPlan(j),
    priority: j.manual ?? j.priority,
    attempt: j.attempt,
    failures: j.failures,
    hold: j.hold,
    backlog: j.backlog,
    roles: sessions.filter((s) =>
      s.issue === j.issue && s.attempt === j.attempt
    ).map((s) => String(s.role)),
  }));
  const history = q.history().filter((h) =>
    jobs.some((j) => j.issue === h.issue)
  ).map((h) => ({
    issue: Number(h.issue),
    ts: String(h.ts),
    event: String(h.event),
  }));
  const delivery = q.outbox.deliverySummary();
  return {
    mode: q.mode(),
    resources: measure(jobs.find((j) => j.stage === "working"), sample),
    delivery,
    metrics: metrics(q),
    pending: delivery.reduce((n, service) => n + service.pending, 0),
    jobs,
    history,
    limit: q.limit,
    grants: user.grants,
    audit: q.audits().map((a) => ({
      action: String(a.action),
      allowed: Boolean(a.allowed),
      ts: String(a.ts),
    })),
  };
}
export function control(
  q: Queue,
  worker: Worker,
  user: Principal,
  c: Command,
  messageId?: string,
) {
  const state = () =>
    JSON.stringify(
      "issue" in c
        ? {
          issue: c.issue,
          stage: q.get(c.issue)?.stage,
          priority: q.get(c.issue)?.manual ?? q.get(c.issue)?.priority,
        }
        : q.mode(),
    );
  const before = state();
  let ok = false;
  try {
    if (!user.grants.includes(c.action)) return false;
    switch (c.action) {
      case "view":
        ok = true;
        break;
      case "pause":
        ok = q.requestMode("paused", messageId);
        break;
      case "resume":
        ok = q.requestMode("running", messageId);
        break;
      case "emergency":
        ok = q.requestMode("emergency", messageId);
        if (ok) worker.interrupt();
        break;
      case "priority":
        ok = q.get(c.issue)?.hold !== "security" &&
          q.rank(c.issue, c.priority, user.id, "human", { messageId });
        break;
      case "decision":
        ok = q.resume(
          c.issue,
          c.changeId,
          user.id + " " + c.reason,
          "blocked",
          c.expected,
        );
        break;
      case "handoff":
      case "reinvestigate":
        ok = !!messageId &&
          q.followUp(c.issue, c.revision, c.action, user.id, messageId);
        if (
          ok && c.action === "handoff" && q.get(c.issue)?.stage === "working"
        ) worker.recover();
        break;
    }
    return ok;
  } finally {
    q.audit(user.id, c.action, before, state(), ok);
  }
}
