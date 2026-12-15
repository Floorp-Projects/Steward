import { beforeDeadline } from "./service_deadline.ts";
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
function resultOf(state: Outcome) {
  switch (state) {
    case "paused":
    case "emergency":
      return "suspended";
    case "observation-unavailable":
    case "supervision-failed":
    case "unconfirmed":
      return "unavailable";
    case "started":
    case "stopped":
    case "quota-confirmed":
    case "resumed":
    case "working":
      return "processed";
    case "idle":
      return "idle";
    default:
      return "waiting";
  }
}
type MonitorOptions = {
  contractGate?: import("./contract_quota.ts").ContractQuota;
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
  const watch = supervisor.watch(intervalMs);
  let interrupted: Outcome | undefined;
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
      if (inFlight && !inFlight.signal.aborted) interrupted = state;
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
    watch.stop();
  }
  async function tick() {
    interrupted = undefined;
    const finish = watch.start();
    let result: Outcome | undefined;
    const cancel = new AbortController();
    inFlight = cancel;
    const pass = AbortSignal.any([signal, cancel.signal]);
    const expires = performance.now() + observationMs;
    try {
      const recovery = supervisor.recoverPending();
      if (recovery) {
        result = recovery;
        report(recovery);
        return;
      }
      const context = supervisor.observationContext();
      let observation: Tick;
      let unavailable = false;
      try {
        observation = await beforeDeadline(expires, observe, pass);
      } catch {
        if (pass.aborted) return;
        unavailable = true;
        observation = { quotaAvailable: false };
      }
      if (pass.aborted) return;
      const state = await supervisor.tickVerified(observation, {
        context,
        readOpening: options.readOpening,
        contractGate: options.contractGate,
        request,
        quotaAvailable,
        signal: pass,
        onStarted: options.onStarted,
      });
      result = unavailable ? "observation-unavailable" : state;
      if (unavailable) report("observation-unavailable");
      if (!pass.aborted) report(state);
    } catch {
      result = "supervision-failed";
      if (!signal.aborted) report("supervision-failed");
    } finally {
      const outcome = interrupted ?? result;
      if (!signal.aborted && outcome) {
        finish(
          supervisor.worker.untrackedWorkspace
            ? "workspaceUntracked"
            : resultOf(outcome),
        );
      }
      if (inFlight === cancel) inFlight = undefined;
      cancel.abort();
    }
  }
}
export async function repeat(
  intervalMs: number,
  signal: AbortSignal,
  wait: typeof delay = delay,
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
