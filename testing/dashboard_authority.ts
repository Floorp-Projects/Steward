import { privateAuthority } from "../private_authority.ts";
import { openingAuthority } from "../opening_authority.ts";
import { reviewOpenings } from "../github_openings.ts";
import { verifyOpening } from "../github_content.ts";
import { readReviewedIssue } from "../github_reader.ts";
import type { Queue } from "../queue.ts";
import { api, eq, signal, updatedAt } from "./signed_case.ts";

// The test server never accepts an issue or a verdict from a browser.
export async function dashboardAuthority(queue: Queue) {
  const issue = 778833;
  const manual = () =>
    Promise.resolve(Response.json({
      repository_url: api,
      number: issue,
      updated_at: updatedAt,
      state: "open",
      user: { id: 42, type: "User" },
      assignees: [],
      title: "fixture-private-title",
      body: "fixture-private-body",
    }));
  const { contentDigest } = await readReviewedIssue(issue, signal, manual);
  const authority = "dashboard-approval-fixture";
  const { openings, readOpening } = openingAuthority({
    origin: "https://review.example.invalid",
    authority,
    manual,
    limit: 100,
    timeoutMs: 2000,
    request: async (req) => {
      if (req.method === "POST") {
        const body = await req.json();
        if (body.issue !== issue) throw Error("Unexpected fixture issue");
        const [reservation, step] = new URL(req.url).pathname.split("/").slice(
          -2,
        );
        return Response.json({
          authority,
          reservation,
          step: Number(step),
          state: "decided",
          decision: { ...body, record: 18, verdict: "normal", contentDigest },
        });
      }
      return Response.json({
        authority,
        repo: "Floorp-Projects/Floorp",
        issue,
        revision: 1,
        state: "open",
        assigned: false,
        updatedAt,
        author: "User",
        verdict: "security",
        contentDigest,
        record: 19,
      });
    },
  });
  queue.github.observe({
    issue,
    updatedAt,
    assigned: false,
    state: "open",
    delivery: "dashboard-opening",
    action: "opened",
  });
  eq((await reviewOpenings(queue, openings, signal)).queued, 1);
  const proof = queue.openingProof(issue)!;
  let requested = false, lookups = 0;
  return async () => {
    if (queue.github.referrals.receipt(issue)) return;
    if (!requested) {
      eq(await verifyOpening(queue, proof, readOpening, signal), false);
    }
    eq(queue.get(issue)?.hold, "security");
    const ref = queue.github.referrals.pending().find((r) =>
      r.issue === issue
    )!;
    const name = "fixture-private-receiver";
    const service = privateAuthority({
      origin: "https://private.example.invalid",
      authority: name,
      timeoutMs: 1000,
      request: (req) => {
        if (req.method === "POST") {
          requested = true;
          throw Error("Synthetic receipt lost");
        }
        if (++lookups === 1) {
          return Promise.resolve(new Response(null, { status: 202 }));
        }
        return Promise.resolve(
          Response.json({
            ...ref,
            authority: name,
            outcome: "accepted",
            record: 778834,
            recipient: 778835,
          }),
        );
      },
    });
    if (!requested) {
      eq(await service.submit(queue, ref, signal), "unconfirmed");
      eq(requested, true);
    } else {
      const stop = new AbortController();
      let status = "";
      await service.monitor(queue, {
        limit: 1,
        intervalMs: 100,
        record: (state) => {
          status = state;
          stop.abort();
        },
      }, stop.signal);
      eq(status, lookups === 1 ? "waiting" : "processed");
      eq(
        queue.github.referrals.receipt(issue)?.recipient,
        lookups === 1 ? undefined : 778835,
      );
      eq(queue.get(issue)?.hold, "security");
    }
  };
}
