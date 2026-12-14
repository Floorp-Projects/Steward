import type { discordGateway } from "./discord_gateway.ts";

type Gateway = ReturnType<typeof discordGateway>;
type Outcome = Awaited<ReturnType<Gateway["dispatch"]>>["kind"];
type Socket = Pick<
  WebSocket,
  "readyState" | "send" | "close" | "addEventListener" | "removeEventListener"
>;
type Timing = {
  now: () => number;
  jitter: () => number;
  schedule: (callback: () => void, delay: number) => () => void;
};
const clock: Timing = {
  now: () => performance.now(),
  jitter: () => Math.random(),
  schedule(callback, delay) {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
};
const attached = new WeakSet<object>();

// Use one fresh, uncompressed JSON connection. The trusted owner either
// already handled HELLO or supplies a synchronous Identify sender. Never resume.
type Start = { heartbeatMs: number; identify?: never } | {
  identify: () => boolean;
  heartbeatMs?: never;
};
export function attachDiscordSocket(
  socket: Socket,
  gateway: Gateway,
  options: Start & {
    readyTimeoutMs: number;
    observe: (kind: Outcome) => void;
  },
  timing = clock,
) {
  const { identify, readyTimeoutMs, observe } = options;
  let heartbeatMs = options.heartbeatMs ?? 0;
  if (
    attached.has(socket) || attached.has(gateway) ||
    gateway.sequence() !== undefined
  ) throw Error("Expected a fresh Gateway connection");
  attached.add(socket);
  attached.add(gateway);
  let closed = false, ready = false;
  let cancel: (() => void) | undefined;
  const start = timing.now(), jitter = timing.jitter();
  let next = identify ? Infinity : start + heartbeatMs * jitter;
  let awaiting = 0, ackBy = Infinity;
  const readyBy = start + readyTimeoutMs;

  function report(kind: Outcome) {
    try {
      observe(kind);
    } catch {
      close();
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    cancel?.();
    gateway.signal.removeEventListener("abort", close);
    socket.removeEventListener("message", message);
    socket.removeEventListener("error", close);
    socket.removeEventListener("close", close);
    gateway.close();
    try {
      socket.close();
    } catch { /* Dispatch is already fenced. */ }
    report("disconnected");
  }
  function active() {
    if (closed) return false;
    const now = timing.now();
    if (
      gateway.signal.aborted || socket.readyState !== 1 || now >= ackBy ||
      (!ready && now >= readyBy)
    ) {
      close();
      return false;
    }
    return true;
  }
  function schedule() {
    if (closed) return;
    cancel?.();
    const deadline = Math.min(next, ackBy, ready ? Infinity : readyBy);
    cancel = timing.schedule(
      tick,
      Math.max(0, Math.ceil(deadline - timing.now())),
    );
  }
  function beat() {
    const now = timing.now();
    // An extra heartbeat request must not extend an outstanding ACK deadline.
    if (awaiting === 0) ackBy = now + heartbeatMs;
    awaiting++;
    next = now + heartbeatMs;
    try {
      socket.send(JSON.stringify({ op: 1, d: gateway.sequence() ?? null }));
    } catch {
      close();
    }
  }
  function tick() {
    if (!active()) return;
    if (timing.now() >= next) beat();
    schedule();
  }
  function message(event: MessageEvent) {
    if (!active()) return;
    try {
      if (typeof event.data !== "string") return close();
      const frame = JSON.parse(event.data);
      if (!active() || !frame || !Number.isSafeInteger(frame.op)) {
        return close();
      }
      if (!heartbeatMs) {
        const interval = frame.d?.heartbeat_interval;
        if (frame.op !== 10 || !valid(interval) || !identify) return close();
        heartbeatMs = interval;
        next = timing.now() + heartbeatMs * jitter;
        if (identify() !== true || !active()) return close();
        schedule();
        return;
      }
      if (frame.op === 11) {
        if (!awaiting || frame.d !== null) return close();
        awaiting--;
        if (awaiting === 0) ackBy = Infinity;
        schedule();
        return;
      }
      if (frame.op === 1) {
        beat();
        schedule();
        return;
      }
      if (frame.op !== 0) return close();
      // dispatch validates READY and advances the sequence synchronously.
      // Do not await REST checks before accepting edits or emergency commands.
      const result = gateway.dispatch("live", frame, active);
      if (!closed && !ready && gateway.sequence() !== undefined) {
        ready = true;
        schedule();
      }
      void result.then(({ kind }) => {
        if (kind === "disconnected") close();
        else if (active()) report(kind);
      }, close);
    } catch {
      close();
    }
  }
  const valid = (ms: number) =>
    Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647;
  if (
    (identify ? options.heartbeatMs !== undefined : !valid(heartbeatMs)) ||
    !valid(readyTimeoutMs) ||
    !(jitter >= 0 && jitter < 1) || !active()
  ) {
    close();
    return { close };
  }
  gateway.signal.addEventListener("abort", close, { once: true });
  socket.addEventListener("message", message);
  socket.addEventListener("error", close);
  socket.addEventListener("close", close);
  schedule();
  return { close };
}
