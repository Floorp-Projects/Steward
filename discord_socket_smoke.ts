import { superviseDiscord } from "./discord_reconnect.ts";
import {
  check,
  frame,
  initial,
  ready,
  room,
  setup,
} from "./testing/discord_session.ts";

// Exercise the actual WebSocket implementation on an ephemeral loopback port.
// Neither endpoint has credentials; all Discord REST reads use synthetic data.
export async function socketSmoke() {
  const state = setup();
  const owner = new AbortController();
  let count = 0;
  const complete = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();
  const send = state.options.request;
  let peer: WebSocket | undefined, waiting = false, confirmed = false;
  state.fake.text = "/emergency";
  state.options.request = (req) => {
    if (!req.url.endsWith("/channels/44")) return send(req);
    waiting = true;
    peer!.send(JSON.stringify({ op: 1, d: null }));
    return stalled.promise;
  };
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, (request) => {
    if (peer || new URL(request.url).pathname !== "/fixture") {
      return new Response(null, { status: 404 });
    }
    const { socket, response } = Deno.upgradeWebSocket(request);
    peer = socket;
    const first = ++count === 1;
    socket.onopen = () => {
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
    };
    let identified = false;
    socket.onmessage = (event) => {
      try {
        if (!identified) {
          check(event.data === "fixture-identify");
          identified = true;
          socket.send(JSON.stringify(ready));
          if (!first) {
            socket.send(JSON.stringify(frame(2, undefined, { id: "102" })));
          }
          return;
        }
        const heartbeat = JSON.parse(event.data);
        check(heartbeat.op === 1 && Object.keys(heartbeat).length === 2);
        socket.send(JSON.stringify({ op: 11, d: null }));
        if (waiting && !confirmed && heartbeat.d === 4) {
          confirmed = true;
          socket.send(
            JSON.stringify(
              frame(5, undefined, { id: "101", channel_id: room.channelId }),
            ),
          );
        }
      } catch (e) {
        complete.reject(e);
      }
    };
    return response;
  });
  let release: (() => boolean) | undefined;
  let disconnectedAt: number | undefined;
  const controller = superviseDiscord(
    state.q,
    state.worker,
    state.inbox,
    state.options,
    {
      accountId: initial.accountId,
      guildId: initial.guildId,
      signal: owner.signal,
      generations: new Map([[initial.channelId, initial.generation], [
        room.channelId,
        room.generation,
      ]]),
      open: () => {
        if (count === 1) {
          check(disconnectedAt !== undefined && Date.now() >= disconnectedAt);
        }
        return new WebSocket("ws://127.0.0.1:" + server.addr.port + "/fixture");
      },
      timeoutMs: 2000,
      identify(socket) {
        socket.send("fixture-identify");
        return true;
      },
      observe(kind) {
        try {
          if (owner.signal.aborted) return;
          if (kind === "ready") {
            if (count === 1) {
              check(release?.() && peer);
              peer.close();
            }
            return;
          }
          if (kind === "disconnected" && count === 1) {
            peer = undefined;
            const state = controller.status();
            check(state.state === "waiting" && !release?.());
            disconnectedAt = state.nextAt;
            return;
          }
          check(count === 2 && peer);
          if (kind === "unconfirmed") {
            check(!waiting && !state.fake.calls && release?.());
            peer.send(JSON.stringify(frame(3, undefined, { id: "102" })));
          } else if (kind === "duplicate") {
            check(!waiting && !state.fake.calls);
            peer.send(JSON.stringify(frame(4)));
          } else if (kind === "accepted") complete.resolve();
          else throw Error("Unexpected Gateway outcome");
        } catch (e) {
          complete.reject(e);
        }
      },
    },
    {
      minMs: 30,
      maxMs: 100,
      attempts: 2,
      windowMs: 5000,
      permit: () => true,
      ready: (authorize) => {
        release = authorize;
      },
    },
  );
  const timer = setTimeout(
    () => complete.reject(Error("Gateway exercise expired")),
    5000,
  );
  try {
    check(controller.status().state === "connecting");
    await complete.promise;
    check(
      confirmed && state.q.mode() === "emergency" && count === 2 &&
        controller.status().state === "released",
    );
    check(
      state.inbox.outcome({ ...initial, ...room, messageId: "101" }) ===
        "accepted",
    );
    owner.abort();
    stalled.resolve(new Response(null, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(state.inbox.outcome(initial) === "unconfirmed");
    return "Gateway loopback OK: HELLO, simulated identification, paced reconnect, held replay, heartbeat, stalled case lookup, independent emergency stop, shutdown";
  } finally {
    clearTimeout(timer);
    owner.abort();
    stalled.resolve(new Response(null, { status: 503 }));
    peer?.close();
    await server.shutdown();
    await server.finished;
    state.close();
  }
}
if (import.meta.main) console.log(await socketSmoke());
