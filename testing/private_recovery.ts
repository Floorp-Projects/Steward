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
