import {
  type DiscordBinding,
  discordGateway,
  sameEmergencyRoom,
} from "./discord_gateway.ts";
import { attachDiscordSocket } from "./discord_socket.ts";
import type { DiscordInbox, DiscordInputs } from "./discord_intake.ts";
import type { Queue } from "./queue.ts";
import type { Worker } from "./worker.ts";

type Socket = Parameters<typeof attachDiscordSocket>[0];
type Options = DiscordBinding & {
  open: () => Socket;
  identify: (socket: Socket) => boolean;
  timeoutMs: number;
  observe: Parameters<typeof attachDiscordSocket>[2]["observe"];
};

// One owner per binding. The caller controls Identify limits and independently
// reviews gaps. Each connect starts held, including the first after a restart.
export function discordConnections(
  q: Queue,
  worker: Worker,
  inbox: DiscordInbox,
  inputs: DiscordInputs,
  options: Options,
  pacing?: { reserve: () => boolean; finish: () => void },
) {
  const { accountId, guildId, signal, open, identify, timeoutMs, observe } =
    options;
  const emergency = structuredClone(inputs.emergency);
  const unchanged = () => sameEmergencyRoom(emergency, inputs.emergency);
  const generations = new Map(options.generations);
  if (
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
  ) throw Error("Invalid Gateway timeout");
  let busy = false;
  function connect() {
    if (busy || signal.aborted || !unchanged()) return null;
    let ready = false, released = false, done = false;
    const gateway = discordGateway(q, worker, inbox, inputs, {
      accountId,
      guildId,
      signal,
      generations,
    }, () => released);
    const relinquish = inbox.reserveReceiver();
    if (!relinquish) {
      gateway.close();
      return null;
    }
    busy = true;
    let socket: Socket;
    const deadline = performance.now() + timeoutMs;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        pacing?.finish();
      } finally {
        relinquish();
        busy = false;
      }
      try {
        observe("disconnected");
      } catch { /* Already closed. */ }
    };
    try {
      if (
        (pacing && pacing.reserve() !== true) || gateway.signal.aborted ||
        performance.now() >= deadline
      ) {
        gateway.close();
        finish();
        return null;
      }
      socket = open();
    } catch {
      gateway.close();
      finish();
      return null;
    }
    const timer = setTimeout(fail, timeoutMs);
    function detach() {
      clearTimeout(timer);
      gateway.signal.removeEventListener("abort", fail);
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", fail);
      socket.removeEventListener("close", fail);
    }
    function fail() {
      if (done) return;
      detach();
      gateway.close();
      try {
        socket.close();
      } catch { /* Already fenced. */ }
      finish();
    }
    function opened() {
      detach();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1 || gateway.signal.aborted) return fail();
      try {
        attachDiscordSocket(socket, gateway, {
          readyTimeoutMs: remaining,
          identify: () => unchanged() && identify(socket),
          observe(kind) {
            if (kind === "disconnected") return finish();
            if (kind === "ready") ready = true;
            observe(kind);
          },
        });
      } catch {
        fail();
      }
    }
    gateway.signal.addEventListener("abort", fail, { once: true });
    socket.addEventListener("open", opened);
    socket.addEventListener("error", fail);
    socket.addEventListener("close", fail);
    if (gateway.signal.aborted || socket.readyState !== 0) {
      fail();
      return null;
    }
    return {
      close: gateway.close,
      release() {
        if (
          done || !unchanged() || !ready || released ||
          gateway.signal.aborted ||
          socket.readyState !== 1
        ) return false;
        released = true;
        return true;
      },
    };
  }
  return { connect };
}
