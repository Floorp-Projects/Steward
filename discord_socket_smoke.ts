import { attachDiscordSocket } from "./discord_socket.ts";
import {
  check,
  frame,
  gateway,
  initial,
  ready,
  room,
  setup,
} from "./testing/discord_session.ts";

// Exercise the actual WebSocket implementation on an ephemeral loopback port.
// Neither endpoint has credentials; all Discord REST reads use synthetic data.
export async function socketSmoke() {
  const state = setup();
  const g = gateway(state);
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
          socket.send(JSON.stringify(frame(2)));
          return;
        }
        const heartbeat = JSON.parse(event.data);
        check(heartbeat.op === 1 && Object.keys(heartbeat).length === 2);
        socket.send(JSON.stringify({ op: 11, d: null }));
        if (waiting && !confirmed && heartbeat.d === 2) {
          confirmed = true;
          socket.send(
            JSON.stringify(
              frame(3, undefined, { id: "101", channel_id: room.channelId }),
            ),
          );
        }
      } catch (e) {
        complete.reject(e);
      }
    };
    return response;
  });
  const socket = new WebSocket(
    "ws://127.0.0.1:" + server.addr.port + "/fixture",
  );
  const timer = setTimeout(
    () => complete.reject(Error("Gateway exercise expired")),
    5000,
  );
  try {
    socket.onerror = () =>
      complete.reject(Error("Gateway exercise unavailable"));
    socket.onopen = () => {
      attachDiscordSocket(socket, g, {
        identify: () => {
          socket.send("fixture-identify");
          return true;
        },
        readyTimeoutMs: 2000,
        observe: (kind) => {
          if (kind === "accepted") complete.resolve();
          else if (kind !== "ready") {
            complete.reject(Error("Unexpected Gateway outcome"));
          }
        },
      });
    };
    await complete.promise;
    check(confirmed && state.q.mode() === "emergency");
    check(
      state.inbox.outcome({ ...initial, ...room, messageId: "101" }) ===
        "accepted",
    );
    g.close();
    stalled.resolve(new Response(null, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(state.inbox.outcome(initial) === "unconfirmed");
    return "Gateway loopback OK: HELLO, simulated identification, heartbeat, stalled case lookup, independent emergency stop, shutdown";
  } finally {
    clearTimeout(timer);
    g.close();
    stalled.resolve(new Response(null, { status: 503 }));
    socket.close();
    peer?.close();
    await server.shutdown();
    await server.finished;
    state.close();
  }
}
if (import.meta.main) console.log(await socketSmoke());
