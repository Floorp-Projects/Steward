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
  return await repeat(intervalMs, signal, wait, async () => {
    const observation = await observe(signal);
    if (!signal.aborted) supervisor.tick(observation);
  });
}

type Observation = Parameters<typeof monitor>[2];
type Outcome =
  | Awaited<ReturnType<Supervisor["tickVerified"]>>
  | "observation-unavailable"
  | "supervision-failed";
type MonitorOptions = {
  readOpening?: import("./github_content.ts").OpeningReader;
  intervalMs: number;
  observationMs: number;
  observe: Observation;
  request: typeof fetch;
  quotaAvailable: () => boolean;
  record: (state: Outcome) => void;
  onStarted?: Parameters<Supervisor["tickVerified"]>[1]["onStarted"];
  signal: AbortSignal;
};

// An unavailable observer must not stall emergency handling or silently open
// a second path to start work. Bound the wait, discard late responses and
// explicitly mark quota unavailable for an active worker.
export async function monitorVerified(
  supervisor: Supervisor,
  options: MonitorOptions,
  wait = delay,
) {
  const {
    intervalMs,
    observationMs,
    signal,
    observe,
    record,
    request,
    quotaAvailable,
  } = options;
  if (
    !Number.isSafeInteger(observationMs) || observationMs <= 0 ||
    observationMs > 0x7fffffff
  ) throw new RangeError("Invalid observation deadline");
  // Reporting is best effort. A slow or failing sink must never own the
  // worker's stop path. Do not copy provider exceptions to the log.
  let warned = false;
  const report = (state: Outcome) => {
    void Promise.resolve().then(() => record(state)).catch(() => {
      if (!warned) console.warn("Supervisor reporting unavailable");
      warned = true;
    });
  };
  // A durable stop may come from another process while observe(), a GitHub
  // read, or the interval wait is stalled. This path can only retire work.
  let inFlight: AbortController | undefined;
  let previous: Outcome | undefined;
  const recoveryTimer = setInterval(() => {
    if (signal.aborted) return;
    let state: Outcome | undefined;
    try {
      state = supervisor.recoverPending();
    } catch {
      state = "supervision-failed";
    }
    if (state) {
      inFlight?.abort();
      if (state !== previous) report(state);
    }
    previous = state;
  }, 100);
  try {
    await repeat(intervalMs, signal, wait, tick);
  } finally {
    clearInterval(recoveryTimer);
    inFlight?.abort();
  }
  async function tick() {
    const cancel = new AbortController();
    inFlight = cancel;
    const pass = AbortSignal.any([signal, cancel.signal]);
    const deadline = new AbortController();
    const combined = AbortSignal.any([pass, deadline.signal]);
    const timeout = setTimeout(() => deadline.abort(), observationMs);
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(Error("Observation ended"));
    combined.addEventListener("abort", abort, { once: true });
    try {
      const recovery = supervisor.recoverPending();
      if (recovery) {
        report(recovery);
        return;
      }
      const context = supervisor.observationContext();
      let observation: Tick;
      let unavailable = false;
      try {
        observation = await Promise.race([stopped.promise, observe(combined)]);
      } catch {
        if (pass.aborted) return;
        unavailable = true;
        observation = { quotaAvailable: false };
      }
      if (pass.aborted) return;
      clearTimeout(timeout);
      const state = await supervisor.tickVerified(observation, {
        context,
        readOpening: options.readOpening,
        request,
        quotaAvailable,
        signal: pass,
        onStarted: options.onStarted,
      });
      if (unavailable) report("observation-unavailable");
      if (!pass.aborted) report(state);
    } catch {
      if (!signal.aborted) report("supervision-failed");
    } finally {
      clearTimeout(timeout);
      combined.removeEventListener("abort", abort);
      if (inFlight === cancel) inFlight = undefined;
      cancel.abort();
    }
  }
}
async function repeat(
  intervalMs: number,
  signal: AbortSignal,
  wait: typeof delay,
  run: () => Promise<void>,
) {
  if (
    !Number.isSafeInteger(intervalMs) || intervalMs <= 0 ||
    intervalMs > 0x7fffffff
  ) {
    throw new RangeError("Expected a positive timer interval in milliseconds");
  }
  async function step() {
    await run();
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
