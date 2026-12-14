import {
  control,
  type DashboardTracking,
  parse,
  type Principal,
  type Sample,
  snapshot,
} from "./controls.ts";
import type { Queue } from "./queue.ts";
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
  origin: string;
  queue: Queue;
  worker: Worker;
  // Resolve the current server-side session and directory on every request.
  identify: (req: Request) => Principal | null | Promise<Principal | null>;
  sample?: () => Sample | undefined;
  tracking?:
    & Omit<DashboardTracking, "origin" | "scope" | "investigation">
    & Pick<TrackingOptions, "reviewedInvestigation">
    & { site: CloudSite };
  demo?: boolean;
};
export function dashboardApi(
  { origin, queue, worker, identify, sample, tracking, demo = false }: Options,
) {
  if (
    new URL(origin).origin !== origin ||
    (demo ? origin !== local : !origin.startsWith("https://"))
  ) {
    throw Error("Invalid dashboard origin");
  }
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
  return async (req: Request) => {
    const fail = (status: number) => new Response(null, { status, headers });
    const url = new URL(req.url);
    if (url.origin !== origin || url.pathname !== "/api" || url.search) {
      return fail(403);
    }
    let command;
    let revision;
    const cursor = (kind: string) => {
      const value = req.headers.get("X-Steward-" + kind + "-Before");
      if (value === null) return;
      return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value)
        : null;
    };
    const historyBefore = cursor("History"), auditBefore = cursor("Audit");
    const period = observation(req);
    if (period === null) return fail(400);
    if (historyBefore === null || auditBefore === null) return fail(400);
    if (req.method === "POST") {
      if (
        req.headers.get("origin") !== origin ||
        req.headers.get("content-type") !== "text/plain"
      ) return fail(403);
      const bytes = await readBoundedBody(req, 256, 3000, /^text\/plain$/);
      if (typeof bytes === "number") return fail(bytes);
      command = parse(new TextDecoder().decode(bytes));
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
        ? { id, intent: JSON.stringify([command, revision ?? null]) }
        : undefined;
      if (!user.grants.includes("view")) {
        queue.auditedCommand(
          user.id,
          command?.action ?? "view",
          command && "issue" in command ? command.issue : undefined,
          () => false,
          request && { ...request, forbidden: true },
        );
        return fail(403);
      }
      if (
        command &&
        !control(queue, worker, user, command, undefined, revision, request)
      ) {
        const forbidden = !user.grants.includes(command.action) ||
          (request &&
            queue.commandResult(user.id, request.id, request.intent)?.reason ===
              "forbidden");
        return fail(forbidden ? 403 : 409);
      }
      const result = !command && id
        ? { commandResult: queue.commandResult(user.id, id) }
        : {};
      return Response.json({
        ...snapshot(
          queue,
          user,
          sample?.(),
          { historyBefore, auditBefore, period },
          references,
        ),
        demo,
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
