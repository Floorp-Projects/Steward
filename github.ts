import { parseIssue, Queue } from "./queue.ts";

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
  const e = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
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
    if (path !== "/hooks/github") return reply(404);
    if (req.method !== "POST") return reply(405);
    const headers = req.headers, id = headers.get("x-github-delivery");
    if (!id || id.length > 128 || !req.body) return reply(400);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for await (const chunk of req.body) {
      size += chunk.length;
      if (size > 2 ** 20) return reply(413);
      chunks.push(chunk.slice());
    }
    const raw = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
    }
    if (!await signed(key, raw, headers)) return reply(401);
    if (headers.get("x-github-event") !== "issues") return reply(204);
    let data;
    try {
      data = decode(raw);
    } catch {
      return reply(400);
    }
    if (!data) return reply(204);
    if (data.event.installation?.id !== installation) return reply(403);
    return reply(q.intake(data.issue, id, data.assigned) ? 202 : 204);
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
  const q = new Queue("steward.sqlite");
  Deno.serve(
    { hostname: "127.0.0.1", port: 8788 },
    receiver(q, key, Number(Deno.env.get("STEWARD_INSTALLATION_ID"))),
  );
}
