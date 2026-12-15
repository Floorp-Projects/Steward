import { openExistingIntake } from "./existing_queue.ts";
import { monitorServices } from "./service_monitor.ts";
import type { SweepResult } from "./service_observations.ts";

export async function watchActiveIssue(
  args: string[],
  signal: AbortSignal,
  report: (state: SweepResult) => void,
  request: typeof fetch = fetch,
) {
  const [path, ms] = args;
  const intervalMs = Number(ms);
  if (
    args.length !== 2 || !path || !/^[1-9][0-9]*$/.test(ms) ||
    intervalMs > 0x7fffffff || typeof request !== "function"
  ) throw Error("Invalid active Issue schedule");
  if (signal.aborted) return;
  const q = openExistingIntake(path);
  try {
    await monitorServices(
      q,
      { activeIssue: { intervalMs, config: { request } } },
      signal,
      ({ state }) => report(state),
    );
  } finally {
    q.close();
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const signals: Deno.Signal[] = Deno.build.os === "windows"
    ? ["SIGINT"]
    : ["SIGINT", "SIGTERM"];
  for (const signal of signals) Deno.addSignalListener(signal, cancel);
  try {
    let previous: SweepResult | undefined;
    await watchActiveIssue(Deno.args, stop.signal, (state) => {
      if (state !== previous) console.log(JSON.stringify({ state }));
      previous = state;
    });
  } catch {
    console.error("Active Issue monitor unavailable.");
    Deno.exitCode = 1;
  } finally {
    for (const signal of signals) Deno.removeSignalListener(signal, cancel);
  }
}
