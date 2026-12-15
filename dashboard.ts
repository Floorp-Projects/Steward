import { hoursIntent } from "./dashboard_hours.ts";
import { parseWeek } from "./hours.ts";
import {
  type DashboardKnowledge,
  knowledgeCounts,
} from "./knowledge_status.ts";
import { priorityStatus } from "./tracking_priority.ts";
import { createHash } from "node:crypto";
import {
  control,
  type DashboardTracking,
  parse,
  type Principal,
  resourceValues,
  type Sample,
  snapshot,
} from "./controls.ts";
import type { Queue } from "./queue.ts";
import type { OutcomeDecision } from "./outcome_metrics.ts";
import type { Worker } from "./worker.ts";
import { readBoundedBody } from "./webhook_body.ts";
import {
  investigationStatus,
  type TrackingOptions,
  trackingScope,
} from "./tracking.ts";
import type { Operation } from "./outbox.ts";
import type { CloudSite } from "./tracking_cloud.ts";

const local = "http://127.0.0.1:8787";
// Only accept a closed vocabulary. The server supplies identity, time and
// decision ID. Never include these generated fields in the retry intent.
function hoursCommand(text: string) {
  if (!text.startsWith("/hours ")) return null;
  const [, start, ...entries] = text.split(" ");
  const week = parseWeek(start, entries);
  return week ? { action: "hours" as const, week } : null;
}
function weeklyReport(queue: Queue) {
  try {
    return queue.readView(() => queue.hours.verifiedWeeks());
  } catch {
    return null;
  }
}
function outcomeCommand(text: string) {
  const proposal =
    /^\/propose #([1-9]\d*) (recurrence|additional-info|misclassification)$/
      .exec(text);
  if (proposal) {
    return {
      action: "decision" as const,
      issue: +proposal[1],
      proposal: proposal[2],
    };
  }
  const m =
    /^\/outcome #([1-9]\d*) ([1-9]\d*) (recurrence|misclassification|other|regression|clear)$/
      .exec(text);
  if (!m || !Number.isSafeInteger(+m[2])) return null;
  return {
    action: "decision" as const,
    issue: +m[1],
    eventId: +m[2],
    outcome: m[3] as OutcomeDecision["outcome"],
  };
}
function recoveryCommand(text: string) {
  const match =
    /^\/recover #([1-9]\d*) ([1-9]\d*) (0|[1-9]\d*) ([^\p{Cc}\p{Cs}\u2028\u2029\uFFFD]+)$/u
      .exec(text);
  if (
    !match || !match[4].trim() || !Number.isSafeInteger(+match[2]) ||
    !Number.isSafeInteger(+match[3])
  ) return null;
  return {
    action: "decision" as const,
    issue: +match[1],
    recover: +match[2],
    modeRevision: +match[3],
    reason: match[4].trim(),
  };
}
function retryCommand(text: string) {
  const match =
    /^\/(?:retry|restore|redeliver) #([1-9]\d*) ([a-f0-9]{64}) ([^\p{Cc}\p{Cs}\u2028\u2029]+)$/u
      .exec(
        text,
      );
  if (!match || !match[3].trim() || match[3].includes("\uFFFD")) return null;
  return {
    action: "decision" as const,
    issue: +match[1],
    ...text.startsWith("/redeliver ")
      ? { redeliver: match[2] }
      : text.startsWith("/restore ")
      ? { restore: match[2] }
      : { retry: match[2] },
    reason: match[3].trim(),
  };
}
function choiceCommand(text: string) {
  const m =
    /^\/choose #([1-9]\d*) (\d+(?:\/\d+){4}(?:\/k[a-f0-9]{64})?) (0|[1-9]\d*) ([^\p{Cc}\p{Cs}\u2028\u2029]+)$/u
      .exec(text);
  if (
    !m || !Number.isSafeInteger(+m[3]) || !m[4].trim() ||
    m[4].includes("\uFFFD")
  ) return null;
  return {
    action: "decision" as const,
    issue: +m[1],
    source: m[2],
    choice: +m[3],
    reason: m[4].trim(),
  };
}
function observation(req: Request) {
  const month = req.headers.get("X-Steward-Month");
  if (month === null) return;
  if (req.method !== "GET") return null;
  const now = new Date();
  const at = month === "current" ? now.toISOString().slice(0, 7) : month;
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(at)) return null;
  const start = new Date(at + "-01T00:00:00.000Z");
  if (start > now) return null;
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  // Exclusive end, including the server observation millisecond.
  const until = new Date(Math.min(+next, +now + 1));
  return { start, until, current: now.toISOString().slice(0, 7) };
}
const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Options = {
  knowledge?: DashboardKnowledge;
  contractScope?: import("./contract_quota.ts").ContractScope;
  handoffs?: import("./dashboard_handoffs.ts").DashboardHandoffs;
  failureReview?: import("./failure_review.ts").FailureReview;
  origin: string;
  queue: Queue;
  worker: Worker | "supervised";
  // Resolve the current server-side session and directory on every request.
  identify: (req: Request) => Principal | null | Promise<Principal | null>;
  sample?: () => Sample | undefined;
  tracking?:
    & Omit<DashboardTracking, "origin" | "scope" | "investigation" | "priority">
    & Pick<TrackingOptions, "reviewedInvestigation" | "reviewedPriority">
    & Partial<Pick<TrackingOptions, "stages">>
    & { site: CloudSite };
  demo?: boolean;
};
export function dashboardApi(
  {
    origin,
    queue,
    worker,
    identify,
    sample,
    knowledge,
    tracking,
    handoffs,
    failureReview,
    contractScope,
    demo = false,
  }: Options,
) {
  if (
    new URL(origin).origin !== origin ||
    (demo ? origin !== local : !origin.startsWith("https://"))
  ) {
    throw Error("Invalid dashboard origin");
  }
  const contract = !demo && contractScope
    ? { contract: contractScope.contract, unit: contractScope.unit }
    : undefined;
  const headers = { "Cache-Control": "no-store" };
  const destination = tracking && !demo ? { ...tracking.site } : undefined;
  if (
    destination &&
    (!destination.origin.startsWith("https://") ||
      new URL(destination.origin).origin !== destination.origin)
  ) {
    throw Error("Invalid tracking origin");
  }
  const scope = destination && trackingScope(destination);
  // Optional telemetry cannot decide whether a committed command is visible.
  // Only consume an immediately available snapshot here.
  function currentSample(): Sample | null | undefined {
    try {
      const value = sample?.();
      if (value === undefined) return;
      if (!value?.usage || !value.limits) return null;
      return {
        generation: value.generation,
        usage: resourceValues(value.usage),
        limits: resourceValues(value.limits),
      };
    } catch {
      return null;
    }
  }
  return async (req: Request) => {
    const fail = (status: number) => new Response(null, { status, headers });
    const url = new URL(req.url);
    if (url.origin !== origin || url.pathname !== "/api" || url.search) {
      return fail(403);
    }
    let command;
    let revision: number | undefined;
    const cursor = (kind: string) => {
      const value = req.headers.get("X-Steward-" + kind + "-Before");
      if (value === null) return;
      return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value)
        : null;
    };
    const historyBefore = cursor("History"), auditBefore = cursor("Audit");
    const deliveryBefore = cursor("Delivery");
    const period = observation(req);
    if (period === null) return fail(400);
    if (
      historyBefore === null || auditBefore === null || deliveryBefore === null
    ) return fail(400);
    if (req.method === "POST") {
      if (
        req.headers.get("origin") !== origin ||
        req.headers.get("content-type") !== "text/plain"
      ) return fail(403);
      const bytes = await readBoundedBody(req, 256, 3000, /^text\/plain$/);
      if (typeof bytes === "number") return fail(bytes);
      const text = new TextDecoder().decode(bytes);
      command = hoursCommand(text) ?? recoveryCommand(text) ??
        retryCommand(text) ??
        choiceCommand(text) ??
        outcomeCommand(text) ?? parse(text);
      if (!command || command.action === "view") return fail(403);
      if (
        "issue" in command &&
        (!Number.isSafeInteger(command.issue) || command.issue < 1)
      ) return fail(400);
      if (command.action !== "emergency") {
        const raw = req.headers.get("X-Steward-Revision");
        if (raw === null && !demo) return fail(428);
        if (raw !== null) {
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
            return fail(400);
          }
          revision = Number(raw);
        }
      }
    } else if (req.method !== "GET") return fail(405);
    try {
      const references = demo ? false : tracking && destination && scope
        ? {
          origin: destination.origin,
          scope: await scope,
          ledger: tracking.ledger,
          canView: tracking.canView,
          priority: (op: Readonly<Operation>) =>
            priorityStatus(op, {
              site: destination,
              stages: tracking.stages ?? {},
              reviewedPriority: tracking.reviewedPriority,
            }),
          investigation: (op: Readonly<Operation>) =>
            investigationStatus(op, {
              site: destination,
              reviewedInvestigation: tracking.reviewedInvestigation,
            }),
        }
        : undefined;
      const user = await identify(req);
      if (!user?.id?.trim()) return fail(401);
      const id = req.headers.get("X-Steward-Command")?.toLowerCase();
      if (id !== undefined && !uuidV4.test(id)) return fail(400);
      // Bind the parsed command and its precondition, never raw request text.
      const request = id && command
        ? {
          id,
          intent: JSON.stringify([
            "week" in command
              ? hoursIntent(command.week)
              : "recover" in command || "choice" in command ||
                  "redeliver" in command || "restore" in command ||
                  "retry" in command
              ? {
                ...command,
                reason: createHash("sha256").update(command.reason).digest(
                  "hex",
                ),
              }
              : command,
            revision ?? null,
          ]),
        }
        : undefined;
      if (
        command &&
        ("week" in command || "proposal" in command || "eventId" in command ||
          "choice" in command ||
          "redeliver" in command || "restore" in command ||
          "retry" in command || "recover" in command) &&
        (!request || revision === undefined)
      ) return fail(428);
      if (!user.grants.includes("view")) {
        queue.auditedCommand(
          user.id,
          command?.action ?? "view",
          command && "issue" in command ? command.issue : undefined,
          (reject) => reject("forbidden"),
          request && { ...request, forbidden: true },
        );
        return fail(403);
      }
      const applied = command &&
        ("week" in command
          ? queue.auditedCommand(user.id, "hours", undefined, (reject) => {
            if (queue.mode() === "emergency") return reject("emergency");
            if (queue.modeRevision() !== revision) return reject("stale");
            try {
              queue.hours.verifiedWeeks();
            } catch {
              return reject("conflict");
            }
            return queue.hours.append(command.week) ||
              queue.hours.matches(command.week);
          }, { ...request!, forbidden: demo || !user.grants.includes("hours") })
          : "proposal" in command
          ? queue.auditedCommand(
            user.id,
            "decision",
            command.issue,
            () =>
              queue.proposeReopen(command.issue, revision!, command.proposal),
            { ...request!, forbidden: !user.grants.includes("decision") },
          )
          : "redeliver" in command
          ? !demo &&
            queue.deliveryReviews.decide(
              user,
              command.issue,
              revision!,
              command.redeliver,
              command.reason,
              request!,
            )
          : "restore" in command
          ? queue.auditedCommand(
            user.id,
            "decision",
            command.issue,
            () =>
              queue.restoreWorkspace(
                command.issue,
                revision!,
                command.restore,
                request!.id,
                user.id + " " + command.reason,
              ),
            { ...request!, forbidden: !user.grants.includes("decision") },
          )
          : "retry" in command
          ? queue.failureReviews.decide(
            user,
            demo ? undefined : failureReview,
            command.issue,
            revision!,
            command.retry,
            command.reason,
            request!,
          )
          : "choice" in command
          ? queue.roles.decide(
            user,
            {
              issue: command.issue,
              attempt: queue.get(command.issue)?.attempt ?? 0,
            },
            1 + Number.parseInt(crypto.randomUUID().slice(-12), 16),
            command.choice,
            command.reason,
            command.source,
            { ...request!, revision: revision! },
          )
          : "eventId" in command
          ? queue.outcomes.classify(user, {
            issue: command.issue,
            eventId: command.eventId,
            outcome: command.outcome,
            previous: revision,
            decisionId: 1 + Number.parseInt(crypto.randomUUID().slice(-12), 16),
            observedAt: new Date().toISOString().slice(0, 19) + "Z",
          }, request)
          : control(
            queue,
            worker,
            user,
            "recover" in command
              ? {
                action: "decision",
                issue: command.issue,
                changeId: "emergency/recovery/" + request!.id,
                reason: command.reason,
                expected: {
                  attempt: command.recover,
                  hold: "interrupted",
                  reason: "emergency",
                  modeRevision: command.modeRevision,
                },
              }
              : command,
            undefined,
            revision,
            request,
          ));
      if (command && !applied) {
        const forbidden = !user.grants.includes(command.action) ||
          (request &&
            queue.commandResult(user.id, request.id, request.intent)?.reason ===
              "forbidden");
        return fail(forbidden ? 403 : 409);
      }
      const result = !command && id
        ? queue.readView(() => ({
          commandResult: queue.commandResult(user.id, id),
          commandDenial: queue.commandDenial(user.id, id),
        }))
        : {};
      const measurement = currentSample();
      return Response.json({
        ...snapshot(
          queue,
          user,
          measurement ?? undefined,
          {
            historyBefore,
            auditBefore,
            deliveryBefore,
            period,
            knowledge: knowledge && !demo
              ? () => knowledgeCounts(queue, user.id, knowledge)
              : undefined,
            handoffs: demo ? undefined : handoffs,
            failureReview: demo ? undefined : failureReview,
          },
          references,
        ),
        demo,
        hours: !demo && user.grants.includes("hours")
          ? weeklyReport(queue)
          : undefined,
        measurementFailed: measurement === null,
        ...(contract
          ? queue.readView(() => ({
            quota: queue.contracts.report(contract),
            quotaRead: queue.contracts.readStatus(contract),
          }))
          : {}),
        ...result,
      }, {
        headers,
      });
    } catch {
      // The command may already have committed. Never invite automatic replay.
      return fail(503);
    }
  };
}
