import type { Queue } from "./queue.ts";

export const quotaHold = {
  hold: "quota",
  reason: "contract quota exhausted",
} as const;

// Only a previously recorded hold can survive an emergency. An ordinary
// interruption must never replace a required specification decision.
export function preserveHold(next?: Parameters<Queue["release"]>[2]) {
  return next?.stage === "blocked" &&
    (next.hold === "spec" || next.hold === "interrupted");
}
