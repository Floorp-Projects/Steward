import { connectionObservation } from "./discord_connection_observation.ts";
import { discordConnections } from "./discord_connection.ts";
import { type RetryLimits, validateLimits } from "./discord_retry_window.ts";
type Args = Parameters<typeof discordConnections>;
type Policy = RetryLimits & {
  permit: (phase: "open" | "identify") => boolean;
  ready: (release: () => boolean) => void;
};
type Status = { state: "waiting"; nextAt: number } | {
  state:
    | "connecting"
    | "held"
    | "released"
    | "stopped"
    | "unavailable"
    | "denied";
  nextAt?: never;
};
const clock = {
  now: () => Date.now(),
  jitter: () => Math.random(),
  schedule(fn: () => void, ms: number) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

// Local pacing is additional to the owner's live permission and Identify
// budget. A fresh connection always needs a fresh, independent gap review.
export function superviseDiscord(
  q: Args[0],
  worker: Args[1],
  inbox: Args[2],
  inputs: Args[3],
  options: Args[4],
  policy: Policy,
  timing = clock,
) {
  const { minMs, maxMs, attempts, windowMs, permit, ready } = policy;
  const limits = { minMs, maxMs, attempts, windowMs };
  validateLimits(limits);
  const { accountId, signal, observe, identify } = options;
  const report = connectionObservation(q.observations);
  const local = new AbortController();
  const active = AbortSignal.any([local.signal, signal]);
  let status: Status = { state: "connecting" };
  let cancel: (() => void) | undefined;
  let current: ReturnType<typeof controller.connect> = null;
  let started: number | undefined;
  let wait: number | undefined;
  let attempted = false;
  function stop(state: "stopped" | "unavailable" | "denied" = "stopped") {
    if (local.signal.aborted) return;
    status = { state };
    cancel?.();
    cancel = undefined;
    signal.removeEventListener("abort", abort);
    local.abort();
    report.stop();
  }
  const abort = () => stop();
  function allowed(phase: "open" | "identify") {
    if (active.aborted) return false;
    try {
      if (permit(phase) === true && !active.aborted) return true;
    } catch { /* Never retry without an explicit permit. */ }
    stop("denied");
    return false;
  }
  function schedule(nextAt: number) {
    if (active.aborted) return;
    const now = timing.now();
    if (
      !Number.isSafeInteger(now) || !Number.isSafeInteger(nextAt) ||
      now < 0
    ) throw Error("Invalid retry deadline");
    status = { state: "waiting", nextAt };
    cancel = timing.schedule(
      attempt,
      Math.min(2147483647, Math.max(1, nextAt - now)),
    );
  }
  const controller = discordConnections(q, worker, inbox, inputs, {
    ...options,
    signal: active,
    identify(socket) {
      if (!allowed("identify")) return false;
      try {
        if (identify(socket) === true) return true;
      } catch { /* Unconfirmed authorization. */ }
      stop("denied");
      return false;
    },
    observe(kind) {
      try {
        if (kind === "disconnected") {
          current = null;
          if (wait !== undefined) schedule(wait);
          else stop("unavailable");
          if (attempted) observe(kind);
          return;
        }
        if (active.aborted) return;
        if (kind === "ready") {
          const handle = current;
          if (!handle) throw Error("No current receiver");
          status = { state: "held" };
          report.record("gatewayHeld");
          ready(() => {
            if (active.aborted || current !== handle || !handle.release()) {
              return false;
            }
            status = { state: "released" };
            report.record("gatewayReleased");
            return true;
          });
        }
        if (!active.aborted) observe(kind);
      } catch {
        stop("unavailable");
      }
    },
  }, {
    reserve() {
      report.start();
      if (!allowed("open")) return false;
      const result = inbox.retries.claim(
        accountId,
        timing.now(),
        limits,
        timing.jitter(),
      );
      if (result.wait !== undefined) {
        wait = result.wait;
        return false;
      }
      started = result.started;
      attempted = true;
      return true;
    },
    finish() {
      if (started !== undefined) {
        const since = started;
        started = undefined;
        try {
          wait = inbox.retries.disconnected(accountId, since, timing.now());
        } catch {
          stop("unavailable");
        }
      }
      if (status.state === "denied") report.finish("gatewayDenied");
      else if (status.state === "unavailable") report.finish("unavailable");
      else if (active.aborted) report.finish(undefined);
      else if (wait !== undefined) {
        report.finish("gatewayWaiting", Math.max(0, wait - timing.now()));
      } else report.finish("unavailable");
    },
  });
  function attempt() {
    if (active.aborted) return;
    cancel = undefined;
    wait = undefined;
    attempted = false;
    status = { state: "connecting" };
    try {
      current = controller.connect();
      if (!current && !cancel) stop("unavailable");
    } catch {
      stop("unavailable");
    }
  }
  if (signal.aborted) abort();
  else {
    signal.addEventListener("abort", abort, { once: true });
    attempt();
  }
  return { stop: abort, status: (): Status => ({ ...status }) };
}
