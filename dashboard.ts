import {
  control,
  parse,
  type Principal,
  type Sample,
  snapshot,
} from "./controls.ts";
import type { Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";
import { readBoundedBody } from "./webhook_body.ts";

const local = "http://127.0.0.1:8787";
type Options = {
  origin: string;
  queue: Queue;
  worker: Worker;
  // Resolve the current server-side session and directory on every request.
  identify: (req: Request) => Principal | null | Promise<Principal | null>;
  sample?: () => Sample | undefined;
  demo?: boolean;
};
export function dashboardApi(
  { origin, queue, worker, identify, sample, demo = false }: Options,
) {
  if (
    new URL(origin).origin !== origin ||
    (demo ? origin !== local : !origin.startsWith("https://"))
  ) {
    throw Error("Invalid dashboard origin");
  }
  const headers = { "Cache-Control": "no-store" };
  return async (req: Request) => {
    const fail = (status: number) => new Response(null, { status, headers });
    const url = new URL(req.url);
    if (url.origin !== origin || url.pathname !== "/api" || url.search) {
      return fail(403);
    }
    let command;
    let revision;
    if (req.method === "POST") {
      if (
        req.headers.get("origin") !== origin ||
        req.headers.get("content-type") !== "text/plain"
      ) return fail(403);
      const bytes = await readBoundedBody(req, 256, 3000, /^text\/plain$/);
      if (typeof bytes === "number") return fail(bytes);
      command = parse(new TextDecoder().decode(bytes));
      if (!command || command.action === "view") return fail(403);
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
      const user = await identify(req);
      if (!user) return fail(401);
      if (!user.grants.includes("view")) {
        queue.auditedCommand(
          user.id,
          command?.action ?? "view",
          command && "issue" in command ? command.issue : undefined,
          () => false,
        );
        return fail(403);
      }
      if (
        command && !control(queue, worker, user, command, undefined, revision)
      ) {
        return fail(user.grants.includes(command.action) ? 409 : 403);
      }
      return Response.json({ ...snapshot(queue, user, sample?.()), demo }, {
        headers,
      });
    } catch {
      // The command may already have committed. Never invite automatic replay.
      return fail(503);
    }
  };
}
