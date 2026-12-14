import { check, frame, initial, room } from "./testing/discord_session.ts";
import { fixture } from "./testing/discord_connection.ts";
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
Deno.test("同じ受信DBで二つ目の接続を開かず、接続失敗・担当終了の後だけ引き継ぐ", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/inbox.sqlite";
  const instances: ReturnType<typeof fixture>[] = [];
  const create = (fail = false) => {
    const env = fixture(3000, path, fail);
    instances.push(env);
    return env;
  };
  try {
    const a = create(), b = create(), failed = create(true);
    check(!failed.connections.connect());
    const first = a.connections.connect();
    check(first && !b.connections.connect() && !b.peers.length);
    a.peers[0].greet();
    await flush();
    check(first.release() && !b.connections.connect() && !b.peers.length);
    check(b.s.q.requestMode("paused"));
    a.owner.abort();
    const next = b.connections.connect();
    check(next);
    b.peers[0].greet();
    b.peers[0].receive(frame(2));
    await flush();
    check(b.s.inbox.outcome(initial) === "unconfirmed" && b.s.fake.calls === 0);
    check(next.release());
  } finally {
    for (const env of instances) {
      env.owner.abort();
      env.s.close();
    }
    Deno.removeSync(dir, { recursive: true });
  }
});
Deno.test("受信専用の排他ファイルを開けない場合は接続前に止まり、復旧後に再試行できる", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/inbox.sqlite";
  const env = fixture(3000, path);
  try {
    const guard = path + ".receiver.sqlite";
    Deno.mkdirSync(guard);
    check(!env.connections.connect() && !env.peers.length);
    Deno.removeSync(guard);
    check(env.connections.connect());
  } finally {
    env.owner.abort();
    env.s.close();
    Deno.removeSync(dir, { recursive: true });
  }
});
