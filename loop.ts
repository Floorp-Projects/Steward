import type { Supervisor, Tick } from "./supervisor.ts";

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

// Observe immediately, then wait after each completed tick. No background startup.
export async function monitor(
  supervisor: Supervisor,
  intervalMs: number,
  observe: (signal: AbortSignal) => Promise<Tick>,
  signal: AbortSignal,
  wait = delay,
) {
  if (
    !Number.isSafeInteger(intervalMs) || intervalMs <= 0 ||
    intervalMs > 0x7fffffff
  ) {
    throw new RangeError("Expected a positive timer interval in milliseconds");
  }
  async function step() {
    const observation = await observe(signal);
    if (signal.aborted) return;
    supervisor.tick(observation);
    if (!signal.aborted) await wait(intervalMs, signal);
  }
  while (!signal.aborted) {
    // An unresponsive observer cannot hold shutdown or apply a late observation.
    const stopped = Promise.withResolvers<void>();
    const cancel = () => stopped.resolve();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([stopped.promise, step()]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}
