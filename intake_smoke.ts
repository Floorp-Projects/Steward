import { receiver } from "./github.ts";
import { Queue, REPO } from "./queue.ts";
import { reviewIntake } from "./review_intake.ts";

// Optional local HTTP exercise. No persistent DB, deployment settings or real
// identities. Only the randomly assigned loopback port is used by the client.
export async function smoke() {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const q = new Queue();
  try {
    const server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, receiver(q, key, 7));
    try {
      const url = "http://127.0.0.1:" + server.addr.port;
      const request = async (
        path: string,
        status: number,
        init: RequestInit = {},
      ) => {
        const res = await fetch(url + path, {
          ...init,
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.timeout(5000),
        });
        await res.body?.cancel();
        if (res.status !== status) {
          throw Error("Unexpected loopback status " + res.status);
        }
      };
      await request("/healthz", 204);
      await request("/readyz", 204);
      const data = {
        action: "opened",
        installation: { id: 7 },
        repository: { full_name: REPO },
        issue: {
          number: 900001,
          state: "open",
          updated_at: "2026-12-10T12:00:00Z",
          assignees: [],
        },
      };
      const body = new TextEncoder().encode(JSON.stringify(data));
      const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
        .toHex();
      const post = {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": "loopback",
          "x-hub-signature-256": "sha256=" + sig,
        },
      };
      await request("/hooks/github", 202, post);
      await request("/hooks/github", 204, post);
      if (
        q.github.list().length !== 1 || q.claim() || q.outbox.pending().length
      ) throw Error("Unexpected intake state");
      const read: typeof fetch = () =>
        Promise.resolve(Response.json({
          ...data.issue,
          repository_url: "https://api.github.com/repos/" + REPO,
          title: "fixture-only",
          body: null,
          user: { id: 123, type: "User" },
        }));
      const inspection = await reviewIntake(q, [
        "inspect",
        String(data.issue.number),
      ], read);
      if (!inspection.ok || !("ref" in inspection)) {
        throw Error("Inspection failed");
      }
      const result = await reviewIntake(q, ["accept", inspection.ref], read);
      if (
        !result.ok || !("result" in result) || result.result !== "queued" ||
        q.get(data.issue.number)?.stage !== "queued" || q.github.list().length
      ) throw Error("Unexpected confirmation");
      return "Loopback OK: ready, accepted once, held, confirmed, queued";
    } finally {
      await server.shutdown();
      await server.finished;
    }
  } finally {
    q.close();
  }
}
if (import.meta.main) console.log(await smoke());
