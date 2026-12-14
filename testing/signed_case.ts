import type { DiscordDeliveryStore } from "../discord_delivery_store.ts";
import type { Services } from "../service_delivery.ts";
import type { TrackingLedger } from "../tracking_ledger.ts";
import type { InvestigationApproval } from "../tracking.ts";
import { DiscordFixture, target, TrackingFixture } from "./services.ts";
import { Queue, REPO } from "../queue.ts";
import { opened } from "../demo.ts";
import { receiver } from "../github.ts";
import { startVerified } from "../github_scheduling.ts";
import { MockGVisor, Worker } from "../worker.ts";

export const { issue } = target;
export const updatedAt = "2026-12-10T12:00:00Z";
export const api = "https://api.github.com/repos/" + REPO;
export const state = {
  number: issue,
  state: "open",
  assignees: [],
  user: { type: "User" },
  repository_url: api,
  updated_at: updatedAt,
};
export const signal = new AbortController().signal;
export function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw Error("Expected " + expected + " got " + actual);
  }
}
export async function signedDelivery(
  event: "issues" | "issue_comment" = "issues",
  payload: object = { ...opened(issue), issue: state },
) {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const body = new TextEncoder().encode(
    JSON.stringify({ ...payload, installation: { id: 7 } }),
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
    .toHex();
  return (q: Queue, delivery = "synthetic-08") =>
    receiver(q, key, 7)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": "sha256=" + sig,
        },
      }),
    );
}
export async function start(
  q: Queue,
  deliver?: Awaited<ReturnType<typeof signedDelivery>>,
) {
  const result = await (deliver ?? await signedDelivery())(q);
  eq(result.status, 202);
  eq(q.github.approvedVersion(issue), null);
  eq(
    q.github.confirm(issue, q.github.get(issue)!.revision, "normal", {
      issue,
      updatedAt,
      state: "open",
      assigned: false,
      author: "User",
    }),
    "queued",
  );
  eq(q.github.approvedVersion(issue), updatedAt);
  const worker = new Worker(q, new MockGVisor());
  const result2 = await startVerified(q, worker, {
    quotaAvailable: () => true,
    signal,
    request: () => Promise.resolve(Response.json(state)),
  });
  if (result2.state !== "started") throw Error("Expected start");
  return { job: result2.job, worker };
}
export function config(
  q: Queue,
  ledger: TrackingLedger,
  store: DiscordDeliveryStore,
  cloud: TrackingFixture,
  discord: DiscordFixture,
  reviews: ReadonlyMap<number, InvestigationApproval>,
): Services {
  return {
    tracking: {
      ...cloud.options(q),
      reviewedInvestigation: (id) => reviews.get(id) ?? null,
      ledger,
      spaceKey: "DEMO",
      stages: {
        queued: "受付",
        working: "作業中",
        qa: "確認中",
        reporter: "回答待ち",
      },
    },
    discord: {
      store,
      reviewed: () => discord.destination,
      request: (r) => discord.request(r),
    },
  };
}
