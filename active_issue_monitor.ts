import { queueMonitorMain, watchQueue } from "./queue_monitor.ts";
import type { SweepResult } from "./service_observations.ts";

export async function watchActiveIssue(
  args: string[],
  signal: AbortSignal,
  report: (state: SweepResult) => void,
  request: typeof fetch = fetch,
) {
  await watchQueue(["activeIssue", ...args], signal, report, request);
}

if (import.meta.main) await queueMonitorMain(["activeIssue", ...Deno.args]);
