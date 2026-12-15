import {
  type DashboardHandoffs,
  handoffSummaries,
} from "./dashboard_handoffs.ts";
import { auditReason } from "./ui/audit.ts";
import { type Job, type Queue, REPO } from "./queue.ts";
import {
  reservationDigest,
  type Service,
  type TrackingLedger,
  validTrackingReceipt,
} from "./tracking_ledger.ts";
import type { Operation } from "./outbox.ts";
import type { investigationStatus } from "./tracking_investigation.ts";
import { queueMetrics } from "./metrics.ts";
import type { OutcomeReport } from "./ui/outcome_types.ts";
import { key, type Limits, type Worker } from "./worker.ts";
type Action =
  | "pause"
  | "resume"
  | "emergency"
  | "priority"
  | "handoff"
  | "reinvestigate"
  | "decision"
  | "hours"
  | "view";
export type Principal = { id: string; grants: readonly Action[] };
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
  expected?: Pick<Job, "attempt" | "hold" | "reason"> & {
    modeRevision?: number;
  };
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
export type Sample = { generation: string; usage: Limits; limits: Limits };
export function resourceValues({ cpu, memoryMiB, diskMiB, seconds }: Limits) {
  return { cpu, memoryMiB, diskMiB, seconds };
}
function measure(
  active: { issue: number; attempt: number } | undefined,
  sample?: Sample,
) {
  if (
    !active || !sample ||
    sample.generation !== active.issue + "/" + active.attempt
  ) return null;
  const usage = resourceValues(sample.usage),
    limits = resourceValues(sample.limits);
  if (
    !Object.values(usage).every((n) => Number.isFinite(n) && n >= 0) ||
    !Object.values(limits).every((n) => Number.isFinite(n) && n > 0)
  ) return null;
  return { issue: active.issue, usage, limits };
}
export type DashboardTracking = {
  origin: string;
  scope: string;
  ledger: Pick<TrackingLedger, "confirmed" | "investigation">;
  canView: (actor: string, service: Service, issue: number) => boolean;
  priority?: (
    op: Readonly<Operation>,
  ) => ReturnType<typeof investigationStatus>;
  investigation?: (
    op: Readonly<Operation>,
  ) => ReturnType<typeof investigationStatus>;
};

type Link = {
  kind: "pull" | "commit" | "qa" | Service;
  href: string;
};
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

function publications(q: Queue) {
  const links = new Map<number, Link[]>();
  const base = "https://github.com/" + REPO;
  for (const { issue, sha, publication, formal } of q.dashboardPublications()) {
    if (
      !positive(issue) || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)
    ) continue;
    const proof = typeof formal === "string" ? JSON.parse(formal) : null;
    const verified = proof?.enabled === 1 && proof.sha === sha &&
      positive(proof.pr) &&
      positive(proof.id) && positive(proof.attempt) &&
      proof.run === proof.id + "/" + proof.attempt &&
      typeof proof.context === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(proof.context);
    if (verified && positive(publication) && proof.pr !== publication) continue;
    const pr = verified ? proof.pr : publication;
    if (!positive(pr)) continue;
    const refs: Link[] = [
      { kind: "pull", href: base + "/pull/" + pr },
      { kind: "commit", href: base + "/commit/" + sha },
    ];
    if (verified) {
      refs.push({
        kind: "qa",
        href: base + "/actions/runs/" + proof.id + "/attempts/" + proof.attempt,
      });
    }
    links.set(issue, refs);
  }
  return links;
}

function trackingLinks(
  q: Queue,
  config: DashboardTracking,
  actor: string,
  issue: number,
) {
  const links: Link[] = [];
  for (const service of ["jira", "confluence"] as const) {
    try {
      if (config.canView(actor, service, issue) !== true) continue;
      const step = config.ledger.confirmed(service, issue);
      if (!step?.result) continue;
      const { intent, result } = step;
      const { id, key, receipt } = result;
      if (
        intent.scope !== config.scope || intent.issue !== issue ||
        intent.service !== service || !positive(intent.serial) ||
        intent.key !==
          "Floorp/" + service + "/" + issue + "/" + intent.serial ||
        !validTrackingReceipt(intent, result) ||
        !/^[0-9a-f]{64}$/.test(result.bodyHash)
      ) continue;
      const op = q.outbox.receivedTracking(
        issue,
        intent.serial,
        service,
        receipt,
      );
      if (
        !op ||
        reservationDigest(intent, op.event, op.payload) !== intent.reservation
      ) continue;
      if (intent.investigation) {
        const record = config.ledger.investigation(intent.key);
        if (
          !record || record.scope !== config.scope ||
          record.result.receipt !== receipt || record.record.event !== op.event
        ) continue;
      }
      if (config.canView(actor, service, issue) !== true) continue;
      if (service === "jira") {
        links.push({ kind: service, href: config.origin + "/browse/" + key });
      } else {
        links.push({
          kind: service,
          href: config.origin + "/wiki/pages/viewpage.action?pageId=" + id,
        });
      }
    } catch {
      // Missing access or an unavailable tracking ledger cannot disable stop controls.
    }
  }
  return links;
}

type Page = {
  handoffs?: DashboardHandoffs;
  knowledge?: () => ReturnType<
    typeof import("./knowledge_status.ts").knowledgeCounts
  >;
  failureReview?: import("./failure_review.ts").FailureReview;
  historyBefore?: number;
  auditBefore?: number;
  deliveryBefore?: number;
  period?: { start: Date; until: Date; current: string };
};
function report(
  q: Queue,
  period: Page["period"],
): OutcomeReport | null | undefined {
  if (!period) return;
  const { start, until, current } = period;
  try {
    return {
      start: start.toISOString(),
      until: until.toISOString(),
      current,
      ...q.outcomes.measure(start, until),
    };
  } catch {
    // A failed aggregate must not prevent refresh or emergency controls.
    return null;
  }
}
function workflowCounts(
  q: Queue,
  tracking: DashboardTracking,
  visible: Set<number>,
) {
  const counts = { uncertain: 0, rejected: 0 };
  for (const row of q.jira.unresolved(tracking.scope)) {
    if (!visible.has(Number(row.issue))) continue;
    if (row.uncertain) counts.uncertain++;
    else counts.rejected++;
  }
  return counts;
}
function approvalCounts(
  q: Queue,
  actor: string,
  tracking: DashboardTracking,
  service: Service,
) {
  const assess = service === "jira"
    ? tracking.priority
    : tracking.investigation;
  if (!assess) return;
  const counts = { waiting: 0, mismatch: 0, invalid: 0 };
  for (const op of q.outbox.awaitingApproval(service)) {
    try {
      if (tracking.canView(actor, service, op.issue) !== true) continue;
      const status = assess(op);
      if (status === "pending-approval") counts.waiting++;
      if (status === "approval-mismatch") counts.mismatch++;
      if (status === "invalid") counts.invalid++;
    } catch {
      return null;
    }
  }
  return counts;
}
export function snapshot(
  q: Queue,
  user: Principal,
  sample?: Sample,
  page?: Page,
  tracking?: DashboardTracking | false,
) {
  if (!user.grants.includes("view")) throw Error("Forbidden");
  return q.readView(() => readSnapshot(q, user, sample, page, tracking));
}
function readSnapshot(
  q: Queue,
  user: Principal,
  sample?: Sample,
  page?: Page,
  tracking?: DashboardTracking | false,
) {
  const published = tracking === false ? undefined : publications(q);
  const decision = !!page && user.grants.includes("decision");
  const visibleJobs = q.dashboardJobs(decision);
  const handoffs = decision && page?.handoffs
    ? handoffSummaries(page.handoffs, user.id, visibleJobs)
    : undefined;
  const scores = decision ? q.priorities.breakdown() : undefined;
  const jobs = visibleJobs.map((job) => ({
    ...job,
    ranking: scores?.get(job.issue)?.priority === job.priority
      ? scores?.get(job.issue)
      : scores?.has(job.issue)
      ? null
      : undefined,
    handoff: handoffs?.get(job.issue),
    change: page?.failureReview && user.grants.includes("decision") &&
        (job.hold === "limit" || job.hold === "unchanged")
      ? q.failureReviews.preview(job.issue, page.failureReview)
      : undefined,
    question: page && job.hold === "spec" && user.grants.includes("view") &&
        user.grants.includes("decision")
      ? q.roles.pendingChoice(job.issue)
      : undefined,
    links: [
      ...(published?.get(job.issue) ?? []),
      ...(tracking ? trackingLinks(q, tracking, user.id, job.issue) : []),
    ],
  }));
  const visible = new Set(jobs.map((j) => j.issue));
  const limit = 25;
  // Feed lifetime metrics every visible event. Keep only the requested page
  // in a circular buffer, including when the cursor points far into the past.
  const buffer: { id: number; issue: number; ts: string; event: string }[] = [];
  let seen = 0;
  function* scan() {
    for (const row of q.dashboardEvents()) {
      if (!page?.historyBefore || row.id < page.historyBefore) {
        buffer[page ? seen % limit : seen] = row;
        seen++;
      }
      yield row;
    }
  }
  const metrics = queueMetrics(jobs, scan());
  const more = !!page && seen > limit;
  const offset = seen % limit;
  const rows = more
    ? buffer.slice(offset).concat(buffer.slice(0, offset))
    : buffer;
  const decisions = page && user.grants.includes("decision")
    ? q.outcomes.subjects(
      rows.filter((r) =>
        ["closed", "reopened", "human-reopened"].includes(r.event)
      ).map((r) => r.id),
    )
    : undefined;
  const history = rows.map(({ id, issue, ts, event }) => ({
    id,
    issue,
    ts,
    event,
    classification: decisions?.get(id),
  }));
  const auditRows = q.audits(page ? limit + 1 : undefined, page?.auditBefore);
  const auditPage = page ? auditRows.slice(-limit) : auditRows;
  const delivery = q.outbox.deliverySummary();
  return {
    mode: q.mode(),
    modeRevision: q.modeRevision(),
    occupied: q.occupied(),
    resources: measure(jobs.find((j) => j.stage === "working"), sample),
    delivery,
    ...(decision && delivery.some((d) => d.uncertain || d.exhausted)
      ? q.deliveryReviews.page(limit, page?.deliveryBefore)
      : { deliveryExceptions: undefined, deliveryNext: null }),
    monitors: q.observations.report(),
    knowledge: page?.knowledge?.(),
    ...q.github.branches.dashboardCounts(),
    jiraWorkflow: tracking
      ? workflowCounts(
        q,
        tracking,
        new Set(
          jobs.filter((j) => j.links.some((l) => l.kind === "jira")).map((j) =>
            j.issue
          ),
        ),
      )
      : undefined,
    priorities: tracking
      ? approvalCounts(q, user.id, tracking, "jira")
      : undefined,
    investigations: tracking
      ? approvalCounts(q, user.id, tracking, "confluence")
      : undefined,
    metrics,
    outcomes: report(q, page?.period),
    pending: delivery.reduce((n, service) => n + service.pending, 0),
    jobs,
    history,
    historyNext: more ? rows[0].id : null,
    auditNext: auditPage.length < auditRows.length
      ? Number(auditPage[0].id)
      : null,
    limit: q.limit,
    grants: user.grants,
    audit: auditPage.map((a) => {
      const base = {
        id: Number(a.id),
        action: String(a.action),
        allowed: Boolean(a.allowed),
        source: String(a.actor).startsWith("google/")
          ? "dashboard"
          : String(a.actor).startsWith("discord/")
          ? "discord"
          : undefined,
        reason: auditReason(a.reason),
        ts: String(a.ts),
      };
      if (a.action !== "priority") return base;
      // Keep private actors and raw audit details server-side. Only project
      // numeric values for cases that are still visible in this snapshot.
      try {
        const before = JSON.parse(String(a.before)),
          after = JSON.parse(String(a.after));
        if (
          before.issue === after.issue && visible.has(before.issue) &&
          Number.isInteger(before.priority) && Number.isInteger(after.priority)
        ) {
          return {
            ...base,
            change: {
              issue: before.issue as number,
              from: before.priority as number,
              to: after.priority as number,
            },
          };
        }
      } catch { /* An old audit entry may not contain a structured change. */ }
      return base;
    }),
  };
}
export function control(
  q: Queue,
  worker: Worker | "supervised",
  user: Principal,
  c: Command,
  message?: string | import("./discord_command_receipts.ts").CommandReceipt,
  observedRevision?: number,
  request?: { id: string; intent: string },
) {
  const discordReceipt = typeof message === "object" ? message : undefined;
  const messageId = typeof message === "string"
    ? message
    : discordReceipt?.message;
  if (message !== undefined && request) throw Error("Ambiguous command source");
  // Pin host work in the same transaction as the decision. Another worker
  // may finish recovery and start a new generation as soon as it commits.
  let generation: string | undefined;
  const accepted = q.auditedCommand(
    user.id,
    c.action,
    "issue" in c ? c.issue : undefined,
    (reject) => {
      if (!user.grants.includes(c.action)) return reject("forbidden");
      switch (c.action) {
        case "view":
          return true;
        case "pause":
          return q.requestMode("paused", messageId, observedRevision, reject);
        case "resume":
          return q.requestMode("running", messageId, observedRevision, reject);
        case "emergency": {
          if (!q.requestMode("emergency", messageId, undefined, reject)) {
            return false;
          }
          const active = q.workingJob();
          if (active) generation = key(active);
          return true;
        }
        case "priority":
          return q.rank(c.issue, c.priority, user.id, "human", {
            messageId,
            observedRevision,
            reject,
          });
        case "decision": {
          // A change ID alone cannot establish that the condition behind a
          // repeated failure has changed, or that the contract quota is back.
          // FailureReviews and Supervisor verify these separately.
          if (q.mode() === "emergency") return reject("emergency");
          const hold = q.get(c.issue)?.hold;
          if (
            hold === "limit" || hold === "unchanged" || hold === "quota" ||
            !c.reason.trim() ||
            !c.changeId.trim()
          ) return reject("conflict");
          if (
            observedRevision !== undefined &&
            q.revision(c.issue) !== observedRevision
          ) return reject("stale");
          return q.resume(
            c.issue,
            c.changeId,
            user.id + " " + c.reason,
            "blocked",
            c.expected,
          );
        }
        case "handoff":
        case "reinvestigate": {
          if (
            !messageId ||
            !q.followUp(c.issue, c.revision, c.action, user.id, messageId)
          ) return false;
          if (c.action === "handoff") {
            const job = q.get(c.issue);
            if (job?.stage === "working" && job.hold === "handoff") {
              generation = key(job);
            }
          }
          return true;
        }
      }
    },
    request && { ...request, forbidden: !user.grants.includes(c.action) },
    discordReceipt,
  );
  // Replayed receipts and idle commands have no generation to stop.
  // A separate control process never touches host resources. The durable
  // mode or handoff plan is enough for the owning supervisor to retire work.
  if (accepted && generation && worker !== "supervised") {
    if (c.action === "emergency") worker.interrupt(generation);
    if (c.action === "handoff") worker.recover(generation);
  }
  return accepted;
}
