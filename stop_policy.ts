import type { Queue } from "./queue.ts";

export const quotaHold = {
  hold: "quota",
  reason: "contract quota exhausted",
} as const;

export function needsWorkspaceReview(reason: unknown) {
  return reason === "workspace owner lost" ||
    reason === "workspace start unconfirmed";
}

// Only a previously recorded hold can survive an emergency. An ordinary
// interruption must never replace a required specification decision.
export function preserveHold(next?: Parameters<Queue["release"]>[2]) {
  return next?.stage === "blocked" &&
    (next.hold === "spec" || next.hold === "interrupted" ||
      (next.hold === undefined && needsWorkspaceReview(next.reason)));
}

type StopPlan = { ref: string; next: Parameters<Queue["release"]>[2] };
// A malformed durable plan must not look like an absent one, or
// authorize retirement into an arbitrary next stage.
export function savedStopPlan(raw: unknown): StopPlan | null {
  if (typeof raw !== "string") return null;
  try {
    const plan = JSON.parse(raw), next = plan?.next;
    if (
      typeof plan?.ref !== "string" || !plan.ref.trim() || !next ||
      Object.keys(plan).length !== 2
    ) return null;
    if (next.stage === "qa") {
      return Object.keys(next).length === 2 && typeof next.sha === "string" &&
          /^[a-f0-9]{40}$/.test(next.sha)
        ? plan
        : null;
    }
    if (
      !["blocked", "reporter", "failed"].includes(next.stage) ||
      typeof next.reason !== "string" || !next.reason.trim()
    ) return null;
    if (Object.keys(next).length === 2) return plan;
    return next.stage === "blocked" && Object.keys(next).length === 3 &&
        ["spec", "quota", "interrupted", "handoff", "github-check"].includes(
          next.hold,
        )
      ? plan
      : null;
  } catch {
    return null;
  }
}
