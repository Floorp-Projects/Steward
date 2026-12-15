import { receiver } from "./github.ts";
import { monitoredListener } from "./intake_listener.ts";
import { Queue, REPO } from "./queue.ts";
import { reviewIntake } from "./review_intake.ts";

async function completion<T>(pending: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error("No HTTP completion signal")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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
    const intake = monitoredListener(receiver(q, key, 7), q.observations, 1);
    const started = Promise.withResolvers<void>(),
      interrupted = Promise.withResolvers<number>();
    const delivered = Promise.withResolvers<boolean>();
    const finishing = Promise.withResolvers<void>();
    const server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, async (req, info) => {
      const id = req.headers.get("x-github-delivery");
      const response = intake.handle(req);
      if (id === "finishing") finishing.resolve();
      if (id === "partial") {
        started.resolve();
        interrupted.resolve((await response).status);
      }
      if (id === "loopback" && (await response).status === 202) {
        const signal = req.signal;
        void info.completed.then(
          () => delivered.resolve(!signal.aborted),
          () => delivered.resolve(false),
        );
      }
      return await response;
    });
    intake.start();
    const report = () =>
      q.observations.report()?.find((row) => row.key === "githubReceiver");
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
      const client = new AbortController();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(body.slice(0, 10));
        },
      });
      const partial = fetch(url + "/hooks/github", {
        ...post,
        body: stream,
        headers: { ...post.headers, "x-github-delivery": "partial" },
        signal: AbortSignal.any([client.signal, AbortSignal.timeout(5000)]),
      }).then(async (r) => {
        await r.body?.cancel();
        return false;
      }, () => true);
      try {
        await Promise.race([
          started.promise,
          partial.then(() => {
            throw Error("Upload ended early");
          }),
        ]);
        await request("/healthz", 204);
        await request("/readyz", 503);
        const row = report();
        if (!row || !("result" in row) || row.result !== "idle") {
          throw Error("Probe counted as delivery");
        }
        await request("/hooks/github", 503, post);
      } finally {
        client.abort();
      }
      if (
        !await partial ||
        ![400, 408].includes(await completion(interrupted.promise)) ||
        intake.active ||
        q.github.list().length
      ) throw Error("Incomplete delivery accepted");
      await request("/readyz", 204);
      await request("/hooks/github", 202, post);
      if (!await completion(delivered.promise)) {
        throw Error("Success reported as abort");
      }
      await request("/hooks/github", 204, post);
      const row = report();
      if (
        !row || !("result" in row) || !row.failed || !row.rejected ||
        row.result !== "intakeErrors"
      ) throw Error("Lost rejection history");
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
      const last = new TextEncoder().encode(
        JSON.stringify({ ...data, issue: { ...data.issue, number: 900002 } }),
      );
      const lastSig = new Uint8Array(
        await crypto.subtle.sign("HMAC", key, last),
      ).toHex();
      const resume = Promise.withResolvers<void>();
      const pending = request("/hooks/github", 202, {
        ...post,
        headers: {
          ...post.headers,
          "x-github-delivery": "finishing",
          "x-hub-signature-256": "sha256=" + lastSig,
        },
        body: new ReadableStream<Uint8Array>({
          async start(c) {
            c.enqueue(last.slice(0, 10));
            await resume.promise;
            c.enqueue(last.slice(10));
            c.close();
          },
        }),
      });
      try {
        await Promise.race([
          finishing.promise,
          pending.then(() => {
            throw Error("Missing final delivery");
          }),
        ]);
        const idle = intake.drain();
        await request("/readyz", 503);
        await request("/healthz", 204);
        await request("/hooks/github", 503, post);
        if (intake.active !== 1 || q.github.list().length) {
          throw Error("Early drain");
        }
        const closing = server.shutdown();
        resume.resolve();
        await Promise.all([pending, idle, closing]);
        if (!q.github.get(900002) || q.github.list().length !== 1) {
          throw Error("Lost delivery while draining");
        }
      } finally {
        resume.resolve();
        await pending.catch(() => {});
      }
    } finally {
      await server.shutdown();
      await server.finished;
      await intake.drain();
      intake.stop();
    }
    if (report()?.phase !== "stopped") throw Error("Missing receiver stop");
    return "Loopback OK: interrupted upload, capacity recovery, completed response, accepted once, confirmed, queued, in-flight shutdown, receiver observations";
  } finally {
    q.close();
  }
}
if (import.meta.main) console.log(await smoke());
