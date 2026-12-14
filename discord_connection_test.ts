import {
  check,
  frame,
  initial,
  ready,
  room,
  setup,
} from "./testing/discord_session.ts";
import { discordConnections } from "./discord_connection.ts";

class Peer extends EventTarget {
  readyState = 0;
  sent: string[] = [];
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data: string) {
    this.sent.push(data);
  }
  receive(data: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) }),
    );
  }
  greet() {
    this.open();
    this.receive({ op: 10, d: { heartbeat_interval: 5000 } });
    this.receive(ready);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function run(test: (env: ReturnType<typeof fixture>) => Promise<void>) {
  const env = fixture();
  try {
    await test(env);
  } finally {
    env.owner.abort();
    env.s.close();
  }
}
function fixture(timeoutMs = 3000) {
  const s = setup(),
    owner = new AbortController(),
    peers: Peer[] = [],
    outcomes: string[] = [];
  const connections = discordConnections(s.q, s.worker, s.inbox, s.options, {
    accountId: initial.accountId,
    guildId: initial.guildId,
    signal: owner.signal,
    generations: new Map([[initial.channelId, initial.generation], [
      room.channelId,
      room.generation,
    ]]),
    open: () => {
      const p = new Peer();
      peers.push(p);
      return p;
    },
    identify: (socket) => {
      socket.send("fixture");
      return true;
    },
    timeoutMs,
    observe: (kind) => {
      outcomes.push(kind);
    },
  });
  return { s, owner, peers, outcomes, connections };
}
Deno.test("再接続後は旧承認で指示を通さず、確認中の投稿は承認後も再生しない", () =>
  run(async ({ s, connections, peers, outcomes }) => {
    s.fake.text = "/pause";
    const first = connections.connect();
    check(first && !first.release() && !connections.connect());
    peers[0].greet();
    await flush();
    check(first.release());
    peers[0].close();
    const next = connections.connect();
    check(next);
    peers[1].greet();
    await flush();
    check(!first.release());
    peers[0].receive(frame(2));
    peers[1].receive(frame(2));
    await flush();
    check(s.fake.calls === 0 && s.inbox.outcome(initial) === "unconfirmed");
    check(next.release() && !next.release());
    peers[1].receive(frame(3));
    await flush();
    check(s.q.mode() === "running" && outcomes.at(-1) === "duplicate");
    peers[1].receive(frame(4, undefined, { id: "101" }));
    await flush();
    check(s.q.mode() === "paused" && outcomes.at(-1) === "accepted");
  }));
Deno.test("通常指示の照合待ちでも緊急停止と削除を受け付け、担当交代で再接続を禁止", () =>
  run(async ({ s, connections, peers, owner }) => {
    s.fake.text = "/emergency";
    const attempt = connections.connect();
    check(attempt);
    peers[0].greet();
    peers[0].receive(frame(2));
    peers[0].receive(frame(3, "MESSAGE_DELETE"));
    peers[0].receive(
      frame(4, undefined, { id: "101", channel_id: room.channelId }),
    );
    await flush();
    check(
      s.q.mode() === "emergency" && s.inbox.outcome(initial) === "withdrawn",
    );
    owner.abort();
    check(
      peers[0].readyState === 3 && !attempt.release() && !connections.connect(),
    );
  }));
Deno.test("接続途中のエラーと担当交代で遅い open から識別を開始しない", () =>
  run(async ({ connections, peers, owner, outcomes }) => {
    check(connections.connect());
    peers[0].dispatchEvent(new Event("error"));
    check(peers[0].readyState === 3 && connections.connect());
    owner.abort();
    for (const p of peers) {
      p.greet();
      check(!p.sent.length);
    }
    await flush();
    check(outcomes.join() === "disconnected,disconnected");
  }));
Deno.test("旧接続への遅い承認と緊急窓口のすり替わりを次の接続に持ち込まない", () =>
  run(async ({ connections, peers, s }) => {
    const old = connections.connect();
    check(old);
    peers[0].greet();
    await flush();
    old.close();
    const current = connections.connect();
    check(current);
    peers[1].greet();
    await flush();
    check(!old.release());
    peers[1].receive(frame(2));
    await flush();
    check(s.fake.calls === 0);
    current.close();
    s.options.emergency = { ...room, channelId: initial.channelId };
    check(!connections.connect() && peers.length === 2);
  }));
Deno.test("開通前に停止した接続は期限切れになり、新規接続だけが識別を開始する", async () => {
  const { s, connections, peers, owner, outcomes } = fixture(30);
  try {
    check(connections.connect());
    await new Promise((resolve) => setTimeout(resolve, 60));
    check(peers[0].readyState === 3 && outcomes.join() === "disconnected");
    check(connections.connect());
    peers[1].greet();
    check(peers[1].sent.join() === "fixture");
  } finally {
    owner.abort();
    s.close();
  }
});
