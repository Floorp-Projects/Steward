import { Queue } from "../queue.ts";
import { opened } from "../demo.ts";
import { privateAuthority } from "../private_authority.ts";
import { eq, signal } from "./signed_case.ts";

// The private recipient commits a receipt. Kill only the synthetic
// sender before it receives that response.
export async function privateRecovery(path: string, child: boolean) {
  const q = new Queue(path);
  const file = path + "-receipt";
  try {
    if (child) eq(q.receive(opened(451), true, undefined, "security"), true);
    const [ref] = q.github.referrals.pending();
    const api = privateAuthority({
      origin: "https://private.example.invalid",
      authority: "private-test",
      timeoutMs: 1500,
      request: async (req) => {
        eq(req.method, child ? "POST" : "GET");
        eq(
          req.url,
          "https://private.example.invalid/v1/referrals/" + ref.reference,
        );
        if (child) {
          const body = await req.json();
          Deno.writeTextFileSync(
            file,
            JSON.stringify({
              ...body,
              record: 751,
              recipient: 221,
              outcome: "accepted",
            }),
            { createNew: true },
          );
          Deno.exit(91);
        }
        return Response.json(JSON.parse(Deno.readTextFileSync(file)));
      },
    });
    eq(await api.submit(q, ref, signal), "accepted");
    eq(q.github.referrals.receipt(451)?.record, 751);
    eq(q.get(451)?.hold, "security");
    eq(q.github.referrals.pending().length, 0);
  } finally {
    q.close();
  }
}
// Lose the monitor while looking up the second receipt. Its predecessor
// remains unavailable, so only a durable page position can advance the scan.
export async function privateSweepRecovery(path: string, child: boolean) {
  const q = new Queue(path);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 4000);
  try {
    const ledger = q.github.referrals;
    if (child) {
      for (const issue of [452, 453, 454]) {
        eq(q.receive(opened(issue), true, undefined, "security"), true);
      }
    }
    const refs = ledger.pending();
    const calls: string[] = [];
    const api = privateAuthority({
      origin: "https://private.example.invalid",
      authority: "private-test",
      timeoutMs: 1000,
      request: (req) => {
        const ref = refs.find((x) => req.url.endsWith("/" + x.reference))!;
        calls.push(req.method + "-" + ref.issue);
        if (
          child && req.method === "GET" && ref.issue === 453 &&
          calls.join() === "POST-452,POST-453,GET-452,GET-453"
        ) Deno.exit(92);
        if (child || req.method !== "GET") {
          return Promise.resolve(new Response(null, { status: 202 }));
        }
        return Promise.resolve(
          Response.json({
            ...ref,
            authority: "private-test",
            record: ref.issue + 100,
            recipient: 221,
            outcome: "accepted",
          }),
        );
      },
    });
    if (child) {
      for (const ref of refs.slice(0, 2)) {
        eq(await api.submit(q, ref, signal), "unconfirmed");
      }
    }
    let pages = 0;
    await api.monitor(q, {
      intervalMs: 5,
      limit: 1,
      record: () => {
        if (++pages === 2) stop.abort();
      },
    }, stop.signal);
    eq(child, false);
    eq(calls.join(), "GET-453,GET-452");
    eq(ledger.pending().length, 1);
    eq(ledger.pending()[0].issue, 454);
    eq(ledger.receipt(453)?.record, 553);
    eq(ledger.receipt(452)?.record, 552);
  } finally {
    clearTimeout(timer);
    q.close();
  }
}
