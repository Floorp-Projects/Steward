import { readInventory } from "./receiver_audit.ts";
import { createHash } from "node:crypto";
import { DeliveryConflict } from "./intake_writer.ts";
import { installationId, openReceiver } from "./receiver_store.ts";
import { parseUniqueJson } from "./unique_json.ts";
import { actions, timestamp } from "./github_intake.ts";
import { parseIssue, Queue, REPO } from "./queue.ts";
import { readWebhookBody } from "./webhook_body.ts";
import { monitoredListener } from "./intake_listener.ts";

const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const comments = ["created", "edited", "deleted"];

function signed(
  key: CryptoKey,
  raw: Uint8Array<ArrayBuffer>,
  headers: Headers,
) {
  const sig = headers.get("x-hub-signature-256");
  if (!sig || !/^sha256=[a-f0-9]{64}$/.test(sig)) return false;
  return crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.fromHex(sig.slice(7)),
    raw,
  );
}
function decode(raw: Uint8Array<ArrayBuffer>) {
  const e = parseUniqueJson(raw);
  const issue = parseIssue(e);
  if (!issue) return null;
  return {
    issue,
    assigned: Boolean(e.issue.assignee || e.issue.assignees?.length),
    event: e,
  };
}
// Trusted fixture path for callers that already have an independent classification.
export async function webhook(
  q: Queue,
  key: CryptoKey,
  raw: Uint8Array<ArrayBuffer>,
  headers: Headers,
  classification: "security" | "assigned" | "normal",
) {
  const id = headers.get("x-github-delivery");
  if (
    !id || headers.get("x-github-event") !== "issues" ||
    !await signed(key, raw, headers)
  ) return false;
  let data;
  try {
    data = decode(raw);
  } catch {
    return false;
  }
  if (!data) return false;
  return q.receive(
    data.event,
    false,
    id,
    classification === "security"
      ? "security"
      : classification === "normal" && !data.assigned
      ? null
      : "assigned",
  );
}

export function receiver(q: Queue, key: CryptoKey, installation: number) {
  if (!Number.isSafeInteger(installation) || installation <= 0) {
    throw Error("Missing installation ID");
  }
  return async (req: Request) => {
    const reply = (status: number) => new Response(null, { status });
    const path = new URL(req.url).pathname;
    if (path === "/healthz" && req.method === "GET") return reply(204);
    if (path === "/readyz" && req.method === "GET") {
      try {
        return reply(q.intakeReady() ? 204 : 503);
      } catch {
        return reply(503);
      }
    }
    if (path !== "/hooks/github") return reply(404);
    if (req.method !== "POST") return reply(405);
    const headers = req.headers, id = headers.get("x-github-delivery");
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !req.body) {
      return reply(400);
    }
    const raw = await readWebhookBody(req);
    if (typeof raw === "number") return reply(raw);
    if (!await signed(key, raw, headers)) return reply(401);
    const event = headers.get("x-github-event");
    const pull = event === "pull_request",
      review = event === "pull_request_review";
    if (!pull && !review && event !== "issues" && event !== "issue_comment") {
      return reply(204);
    }
    let e;
    try {
      e = parseUniqueJson(raw);
    } catch {
      return reply(400);
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) return reply(400);
    if (e.installation?.id !== installation) return reply(403);
    if (e.repository?.full_name !== REPO) return reply(204);
    const record = (issue: number, write: () => boolean) =>
      q.intakeWriter.delivery(
        id,
        issue,
        createHash("sha256").update(event + "\0").update(raw).digest("hex"),
        write,
      );
    if (pull || review) {
      const allowed = pull
        ? [
          "synchronize",
          "edited",
          "closed",
          "reopened",
          "converted_to_draft",
          "ready_for_review",
        ]
        : ["submitted", "dismissed", "edited"];
      if (!allowed.includes(e.action)) return reply(204);
      const pr = e.pull_request;
      if (
        !positive(pr?.number) ||
        (pull
          ? e.number !== pr.number || e.review !== undefined
          : !positive(e.review?.id))
      ) return reply(400);
      if (
        pr.head?.repo?.full_name !== REPO ||
        pr.base?.repo?.full_name !== REPO ||
        typeof pr.head.ref !== "string"
      ) return reply(204);
      const issue = Number(/^steward\/([1-9][0-9]*)$/.exec(pr.head.ref)?.[1]);
      if (!positive(issue)) return reply(204);
      try {
        const changed = await record(
          issue,
          () => q.observePullRequest(issue, pr.number, id),
        );
        return reply(changed ? 202 : 204);
      } catch (error) {
        return reply(error instanceof DeliveryConflict ? 409 : 503);
      }
    }
    if (!(event === "issues" ? actions : comments).includes(e.action)) {
      return reply(204);
    }
    if (event === "issues" && Object.hasOwn(e, "comment")) return reply(400);
    const i = e.issue;
    if (!i || !Number.isSafeInteger(i.number) || i.number <= 0) {
      return reply(400);
    }
    if (Object.hasOwn(i, "pull_request")) return reply(204);
    if (
      !timestamp(i.updated_at) || !["closed", "open"].includes(i.state) ||
      (e.action === "closed" && i.state !== "closed") ||
      (["reopened", "opened"].includes(e.action) && i.state !== "open") ||
      !Array.isArray(i.assignees) ||
      !i.assignees.every((a: unknown) =>
        a && typeof a === "object" && !Array.isArray(a)
      ) ||
      (i.assignee != null &&
        (typeof i.assignee !== "object" || Array.isArray(i.assignee)))
    ) return reply(400);
    if (
      i.state === "closed" && i.closed_at != null &&
      (!timestamp(i.closed_at) || i.closed_at > i.updated_at)
    ) return reply(400);
    const assigned = i.assignee != null || i.assignees.length > 0;
    if (e.action === "assigned" && !assigned) return reply(400);
    try {
      if (event === "issue_comment") {
        const c = e.comment;
        if (
          !positive(c?.id) || !positive(c.user?.id) || !positive(i.user?.id) ||
          !positive(e.sender?.id) || !timestamp(c.created_at) ||
          !timestamp(c.updated_at) || c.created_at > c.updated_at ||
          c.issue_url !==
            "https://api.github.com/repos/" + REPO + "/issues/" + i.number
        ) return reply(400);
        if (c.user.type === "Bot" && e.action !== "created") {
          const withdrawn = await record(
            i.number,
            () =>
              q.github.answers.withdrawQuestion(
                i.number,
                c.id,
                c.user.id,
                id,
              ),
          );
          return reply(withdrawn ? 202 : 204);
        }
        if (
          i.user.type !== "User" || c.user.type !== "User" ||
          c.user.id !== i.user.id
        ) return reply(204);
        // Moderator edits and deletions invalidate outstanding reviews. Only
        // a fresh comment or edit made by the reporter can authorize a retry.
        const eligible = e.action !== "deleted" && e.sender.type === "User" &&
          e.sender.id === i.user.id && !assigned;
        if (!eligible && e.action === "created") return reply(204);
        const notice = {
          issue: i.number,
          comment: c.id,
          reporter: i.user.id,
          created: c.created_at,
          updated: c.updated_at,
          seen: i.updated_at,
          delivery: id,
          action: e.action,
          eligible,
        };
        const stored = await record(i.number, () => {
          const followup = q.github.followups.observe(
            notice,
            i.state === "closed",
            i.closed_at ?? undefined,
          );
          if (followup !== undefined) return followup;
          if (i.state === "closed" && e.action === "created") return false;
          return q.github.answers.observe({
            ...notice,
            eligible: eligible && i.state === "open",
          });
        });
        return reply(stored ? 202 : 204);
      }
      const changed = await record(i.number, () =>
        q.github.observe({
          issue: i.number,
          senderBot: e.sender?.type === "Bot" && positive(e.sender.id)
            ? e.sender.id
            : undefined,
          delivery: id,
          action: e.action,
          updatedAt: i.updated_at,
          closedAt: i.state === "closed" ? i.closed_at ?? undefined : undefined,
          state: i.state,
          assigned,
        }));
      return reply(changed ? 202 : 204);
    } catch (error) {
      if (error instanceof DeliveryConflict) return reply(409);
      // Do not acknowledge a delivery whose transaction did not commit.
      return reply(503);
    }
  };
}
if (import.meta.main) {
  const secret = Deno.env.get("STEWARD_WEBHOOK_SECRET");
  if (!secret?.trim()) throw Error("Configure STEWARD_WEBHOOK_SECRET");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const installation = installationId(Deno.env.get("STEWARD_INSTALLATION_ID"));
  const args = [...Deno.args];
  const ephemeral = args.at(-1) === "--ephemeral-port";
  if (ephemeral) args.pop();
  const reviewed = args[0] === "--restore-reviewed";
  const inventory = reviewed || args[0] === "--restore-inventory";
  if (
    args.length &&
    (args.length !== 2 || (!inventory && args[0] !== "--restore") ||
      !/^sha256:[a-f0-9]{64}$/.test(args[1]))
  ) throw Error("Invalid receiver startup arguments");
  const q = openReceiver(
    "steward.sqlite",
    installation,
    args[1],
    inventory ? readInventory() : undefined,
    reviewed,
  );
  try {
    const listener = monitoredListener(
      receiver(q, key, installation),
      q.observations,
    );
    const server = Deno.serve(
      {
        hostname: "127.0.0.1",
        port: ephemeral ? 0 : 8788,
        onListen: ({ port }) =>
          console.log("Steward receiver listening on 127.0.0.1:" + port),
        onError: () => new Response(null, { status: 503 }),
      },
      listener.handle,
    );
    listener.start();
    let draining = false;
    const stop = () => {
      if (draining) return;
      draining = true;
      void listener.drain();
      void server.shutdown();
    };
    Deno.addSignalListener("SIGINT", stop);
    if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", stop);
    try {
      await server.finished;
    } finally {
      Deno.removeSignalListener("SIGINT", stop);
      if (Deno.build.os !== "windows") {
        Deno.removeSignalListener("SIGTERM", stop);
      }
      await listener.drain();
      listener.stop();
    }
  } finally {
    q.close();
  }
}
