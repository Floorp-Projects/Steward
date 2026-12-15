import { superviseDiscord } from "./discord_reconnect.ts";
import { fixture } from "./testing/discord_connection.ts";
import { check, frame, initial, room } from "./testing/discord_session.ts";
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
function setup(path = ":memory:", fail = false) {
  const env = fixture(3000, path, fail);
  const { s, owner, peers, options } = env;
  let now = 1000;
  const timers = new Map<() => void, number>();
  const reviews: Array<() => boolean> = [];
  const clock = {
    now: () => now,
    schedule(fn: () => void, ms: number) {
      timers.set(fn, now + ms);
      return () => {
        timers.delete(fn);
      };
    },
    jitter: () => 0,
  };
  const advance = (to: number) => {
    now = to;
    for (const [fn, due] of [...timers]) {
      if (due <= now) {
        timers.delete(fn);
        fn();
      }
    }
  };
  const policy = {
    minMs: 10,
    maxMs: 40,
    attempts: 3,
    windowMs: 100,
    permit: (_phase: "open" | "identify") => true,
    ready: (release: () => boolean) => {
      reviews.push(release);
    },
  };
  const start = () =>
    superviseDiscord(s.q, s.worker, s.inbox, s.options, options, policy, clock);
  return {
    ...env,
    peers,
    start,
    policy,
    advance,
    reviews,
    timers,
    close() {
      owner.abort();
      s.close();
    },
  };
}

Deno.test("自動再接続で通常指示は新たな承認まで保留し、緊急停止は別枠で扱う", async () => {
  const env = setup();
  const { s, peers, start, advance, reviews, timers, owner } = env;
  try {
    const run = start();
    peers[0].greet();
    await flush();
    check(reviews[0]());
    advance(1020);
    peers[0].close();
    check(run.status().nextAt === 1030 && timers.size === 1);
    advance(1029);
    check(peers.length === 1);
    advance(1030);
    peers[1].greet();
    await flush();
    check(!reviews[0]() && reviews.length === 2);
    s.fake.text = "/emergency";
    peers[1].receive(frame(2));
    peers[1].receive(
      frame(3, undefined, { id: "101", channel_id: room.channelId }),
    );
    await flush();
    check(
      s.inbox.outcome(initial) === "unconfirmed" && s.q.mode() === "emergency",
    );
    peers[1].close();
    owner.abort();
    advance(2000);
    check(
      Number(peers.length) === 2 && !reviews[1]() && !Number(timers.size) &&
        run.status().state === "stopped",
    );
  } finally {
    env.close();
  }
});

Deno.test("接続失敗の間隔と移動窓の上限を再起動後も保持し、早いタイマーでは開始しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const first = setup(path, true);
  try {
    const run = first.start();
    check(run.status().nextAt === 1010);
    first.advance(1010);
    check(run.status().nextAt === 1030);
    first.advance(1030);
    check(run.status().nextAt === 1100);
  } finally {
    first.close();
  }
  const second = setup(path);
  try {
    second.advance(1040);
    const run = second.start();
    check(!second.peers.length && run.status().nextAt === 1100);
    second.advance(1099);
    check(!second.peers.length);
    second.advance(1100);
    check(Number(second.peers.length) === 1);
    second.peers[0].close();
    check(run.status().nextAt === 1140);
    run.stop();
    second.advance(3000);
    check(Number(second.peers.length) === 1);
  } finally {
    second.close();
    Deno.removeSync(path);
    Deno.removeSync(path + ".receiver.sqlite");
  }
});
Deno.test("許可失効・本人確認開始の失敗と監視処理の例外は連続接続せず停止", async () => {
  for (
    const cause of [
      "open",
      "identify",
      "permit-error",
      "identify-error",
      "ready",
      "observer",
      "lock",
      "write",
      "late-write",
      "clock",
    ]
  ) {
    const env = setup();
    const { s, options, peers, policy, start, advance, timers } = env;
    let unlock: (() => void) | null = null;
    try {
      if (cause === "lock") unlock = s.inbox.reserveReceiver();
      if (cause === "write") {
        s.db.exec(
          "CREATE TRIGGER skipped BEFORE INSERT ON discord_connect_attempts BEGIN SELECT RAISE(IGNORE);END",
        );
      }
      policy.permit = (phase) => {
        if (cause === "permit-error") throw Error("source unavailable");
        return phase !== cause;
      };
      if (cause === "identify-error") {
        options.identify = () => {
          throw Error("unavailable");
        };
      }
      if (cause === "ready") {
        policy.ready = () => {
          throw Error("not approved");
        };
      }
      if (cause === "observer") {
        options.observe = () => {
          throw Error("unavailable");
        };
      }
      const run = start();
      if (["lock", "write", "open", "permit-error"].includes(cause)) {
        check(!peers.length);
      } else {
        if (cause === "clock") advance(990);
        if (cause === "late-write") {
          s.db.exec(
            "CREATE TRIGGER skipped BEFORE UPDATE ON discord_connect_attempts BEGIN SELECT RAISE(IGNORE);END",
          );
        }
        if (cause === "late-write" || cause === "clock") peers[0].close();
        else {
          peers[0].greet();
          await flush();
        }
        check(peers[0].readyState === 3);
        if (cause === "identify") check(!peers[0].sent.length);
      }
      advance(5000);
      const denied = ["open", "identify", "permit-error", "identify-error"]
        .includes(cause);
      check(
        run.status().state === (denied ? "denied" : "unavailable") &&
          !timers.size && peers.length <= 1,
      );
      unlock?.();
      unlock = null;
      const again = s.inbox.reserveReceiver();
      check(again);
      again();
    } finally {
      unlock?.();
      env.close();
    }
  }
});

Deno.test("受信排他を返す前に再接続期限を保存し、早いタイマーと別管理者でも枠を増やさない", () => {
  const env = setup();
  const { s, start, advance, peers, timers, options } = env;
  try {
    const saved = s.inbox.retries.disconnected.bind(s.inbox.retries);
    let exclusive = false;
    s.inbox.retries.disconnected = (...args) => {
      const other = s.inbox.reserveReceiver();
      exclusive = !other;
      other?.();
      return saved(...args);
    };
    const run = start();
    advance(1500);
    peers[0].close();
    check(exclusive && run.status().nextAt === 1510);
    const wake = [...timers.keys()][0];
    timers.delete(wake);
    wake();
    check(peers.length === 1 && Number(timers.size) === 1);
    run.stop();
    options.open = () => {
      throw Error("unavailable");
    };
    const other = start();
    check(other.status().nextAt === 1510);
    advance(1510);
    check(other.status().nextAt === 1520);
  } finally {
    env.close();
  }
});
Deno.test("再接続上限・期限・乱数の境界を守り、担当交代で古いタイマーと解除を無効化", () => {
  const env = setup();
  const { s, policy, start, advance, peers, timers, owner } = env;
  try {
    const store = s.inbox.retries;
    const account = initial.accountId;
    for (
      const invalid of [{ minMs: 0 }, { maxMs: 1 }, { attempts: 1.1 }, {
        windowMs: 2147483648,
      }]
    ) {
      let refused = false;
      try {
        store.claim(account, 1000, { ...policy, ...invalid }, 0);
      } catch {
        refused = true;
      }
      check(refused && !s.db.isTransaction);
    }
    for (const bad of [-1, NaN, 1]) {
      let refused = false;
      try {
        store.claim(account, 1000, policy, bad);
      } catch {
        refused = true;
      }
      check(refused && !s.db.isTransaction);
    }
    const first = store.claim(account, 1000, policy, 0.99);
    check(
      first.delay === 19 && store.claim(account, 1018, policy, 0).wait === 1019,
    );
    check(store.claim(account, 1019, policy, 0.99).delay === 39);
    check(store.claim(account, 1058, policy, 0.99).delay === 40);
    advance(1060);
    const run = start();
    check(run.status().nextAt === 1100 && !peers.length);
    const wake = [...timers.keys()][0];
    owner.abort();
    advance(1100);
    wake();
    check(!timers.size && !peers.length && run.status().state === "stopped");
  } finally {
    env.close();
  }
});
Deno.test("接続記録と台帳の状態を区別し、競合や旧監視の停止で現担当の記録を変えない", async () => {
  const env = setup();
  const { start, peers, reviews, s, advance } = env;
  const row = () =>
    s.q.observations.report()?.find((r) => r.key === "discordGateway");
  function verify(expected: string, phase = "scheduled") {
    const r = row();
    check(r && "result" in r && r.result === expected && r.phase === phase);
  }
  try {
    const old = start();
    verify("gatewayConnecting");
    peers[0].greet();
    await flush();
    verify("gatewayHeld");
    const conflict = start();
    check(conflict.status().state === "unavailable");
    verify("gatewayHeld");
    check(reviews[0]());
    verify("gatewayReleased");
    peers[0].close();
    verify("gatewayWaiting");
    env.timers.clear(); // A delayed callback has not yet run in the previous supervisor.
    advance(1010);
    const current = start();
    old.stop();
    verify("gatewayConnecting");
    peers[1].greet();
    await flush();
    verify("gatewayHeld");
    current.stop();
    verify("gatewayHeld", "stopped");
  } finally {
    env.close();
  }
});
Deno.test("接続記録の保存失敗は緊急停止にも承認の保留にも影響しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const env = setup(path);
  const { s, start, peers } = env;
  try {
    s.db.exec(
      "CREATE TRIGGER no_observation BEFORE INSERT ON service_observations BEGIN SELECT RAISE(ABORT,'fixture');END",
    );
    const run = start();
    peers[0].greet();
    await flush();
    s.fake.text = "/emergency";
    peers[0].receive(
      frame(2, undefined, { id: "101", channel_id: room.channelId }),
    );
    await flush();
    check(run.status().state === "held" && s.q.mode() === "emergency");
    check(
      s.q.observations.report()?.find((r) => r.key === "discordGateway")
        ?.phase === "unobserved",
    );
  } finally {
    env.close();
    Deno.removeSync(path);
    Deno.removeSync(path + ".receiver.sqlite");
  }
});
