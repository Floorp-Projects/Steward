import { watchQueue } from "../queue_monitor.ts";
import { Queue } from "../queue.ts";
import { openingAuthority } from "../opening_authority.ts";
import { reviewOpenings } from "../github_openings.ts";
import { readReviewedIssue } from "../github_reader.ts";
import { eq, issue, signal, signedDelivery, state } from "./signed_case.ts";

const manual = () =>
  Promise.resolve(
    Response.json({
      ...state,
      user: { id: 55, type: "User" },
      title: "synthetic-title",
      body: "synthetic-report",
    }),
  );
const config = {
  authority: "synthetic-approval",
  origin: "https://review.example.invalid",
  limit: 10,
  timeoutMs: 1000,
  manual,
};

// The authority persists its second decision but the queue never sees the
// response. A new process must use the original immutable lookup only.
export async function openingRecovery(path: string, child: boolean) {
  const q = new Queue(path);
  const file = path + "-receipt";
  let posts = 0, gets = 0;
  try {
    if (child) eq((await (await signedDelivery())(q)).status, 202);
    else {
      const claim = q.github.openingClaims.get(issue);
      if (claim?.phase !== "checking" || claim.step !== 2) {
        throw Error("Missing opening claim");
      }
      eq(q.claimCandidate(), null);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, claim.expires - Date.now() + 5))
      );
    }
    const { contentDigest } = await readReviewedIssue(issue, signal, manual);
    const request = async (req: Request) => {
      if (req.method === "POST") {
        posts++;
        eq(child, true);
        const [reservation, step] = new URL(req.url).pathname.split("/")
          .slice(-2);
        eq(Number(step), posts);
        const record = {
          reservation,
          step: posts,
          authority: config.authority,
          state: "decided",
          decision: {
            ...await req.json(),
            record: posts,
            contentDigest,
            verdict: posts === 1 ? "normal" : "security",
          },
        };
        if (posts === 2) {
          Deno.writeTextFileSync(
            file,
            JSON.stringify({ url: req.url, record }),
            { createNew: true },
          );
          Deno.exit(89);
        }
        return Response.json(record);
      }
      gets++;
      const { url, record } = JSON.parse(Deno.readTextFileSync(file));
      eq(req.method, "GET");
      eq(req.url, url);
      return Response.json(record);
    };
    if (child) {
      const stop = new AbortController();
      const watchdog = setTimeout(() => stop.abort(), 5000);
      try {
        await watchQueue(
          [
            "openings",
            path,
            "60000",
            config.origin,
            config.authority,
            String(config.timeoutMs),
            String(config.limit),
          ],
          stop.signal,
          () => stop.abort(),
          manual,
          request,
        );
        throw Error("Expected interruption after approval");
      } finally {
        clearTimeout(watchdog);
      }
    }
    const { openings } = openingAuthority({ ...config, request });
    eq((await reviewOpenings(q, openings, signal)).isolated, 1);
    eq((await reviewOpenings(q, openings, signal)).isolated, 0);
    eq(posts, 0);
    eq(gets, 1);
    eq(q.github.privateHandoffs()[0].record, 2);
    eq(q.github.referrals.pending().length, 1);
    eq(q.dashboardJobs().length, 0);
    eq(q.outbox.pending().length, 0);
    eq(q.claimCandidate(), null);
  } finally {
    q.close();
  }
}
