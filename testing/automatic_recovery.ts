import { Queue, REPO } from "../queue.ts";
import { reviewOpenings } from "../github_openings.ts";
import { importBacklogPage } from "../github_scheduling.ts";
import { deliverServices } from "../service_delivery.ts";
import { TrackingLedger } from "../tracking_ledger.ts";
import { TrackingFixture } from "./services.ts";
import {
  eq,
  issue,
  signal,
  signedDelivery,
  state,
  updatedAt,
} from "./signed_case.ts";

const report = {
  ...state,
  user: { id: 55, type: "User" },
  title: "synthetic-auto-title",
  body: "synthetic-auto-body",
};
const manual = () => Promise.resolve(Response.json(report));
const decision = {
  authority: "fixture",
  repo: REPO,
  issue,
  revision: 1,
  updatedAt,
  assigned: false,
  author: "User",
  state: "open",
  record: 1,
  contentDigest: "sha256:" + "b".repeat(64),
  verdict: "normal",
} as const;
export const autoLost = 84;

// Record only the simulated provider's state on disk. Exit before returning
// the response to the real tracking and queue ledgers.
export async function automaticRecovery(path: string, crash: boolean) {
  const q = new Queue(path), ledger = new TrackingLedger(path + "-tracking");
  const cloud = new TrackingFixture(issue);
  const tracking = { ...cloud.options(q), ledger, spaceKey: "DEMO" };
  const remote = path + "-provider";
  try {
    if (crash) {
      const deliver = await signedDelivery();
      eq((await deliver(q)).status, 202);
      eq(
        (await reviewOpenings(q, {
          authority: decision.authority,
          request: manual,
          classify: () => Promise.resolve(decision),
          limit: 1,
          timeoutMs: 2000,
        }, signal)).queued,
        1,
      );
      await deliverServices(
        q,
        {
          tracking: {
            ...tracking,
            send: async (req) => {
              const result = await cloud.http(req);
              if (req.method === "POST") {
                eq(cloud.tasks.length, 1);
                const { tasks, fields, description } = cloud;
                Deno.writeTextFileSync(
                  remote,
                  JSON.stringify({ tasks, fields, description }),
                  { createNew: true },
                );
                Deno.exit(autoLost);
              }
              return result;
            },
          },
          readOpening: { manual, automatic: () => Promise.resolve(decision) },
        },
        signal,
        "jira",
      );
      throw Error("Missing interruption after Jira success");
    }
    const { tasks, fields, description } = JSON.parse(
      Deno.readTextFileSync(remote),
    );
    Object.assign(cloud, { tasks, fields, description });
    eq(ledger.confirmed("jira", issue), undefined);
    const reservation = ledger.head("jira", issue)?.intent.key;
    if (!reservation) throw Error("No durable Jira reservation");
    eq(q.outbox.pending("jira").some((op) => op.uncertain), true);
    const sweep = await importBacklogPage(q, 1, {
      signal,
      request: () =>
        Promise.resolve(
          Response.json([{ ...report, body: "synthetic-auto-change" }]),
        ),
    });
    eq(sweep.held, 1);
    eq(q.github.restricted(issue), true);
    eq(q.claimCandidate(), null);
    for (let i = 0; i < 2; i++) {
      await deliverServices(q, { tracking }, signal, "jira");
      eq(cloud.writes.length, 0);
      eq(cloud.tasks.length, 1);
      const confirmed = ledger.confirmed("jira", issue);
      eq(confirmed?.intent.key, reservation);
      eq(confirmed?.result?.id, "23");
      eq(confirmed?.result?.key, "DEMO-1");
      eq(q.outbox.pending("jira").some((op) => op.uncertain), false);
      eq(q.github.get(issue)?.revision, 2);
    }
    eq(cloud.reads > 0, true);
  } finally {
    ledger.close();
    q.close();
  }
}
