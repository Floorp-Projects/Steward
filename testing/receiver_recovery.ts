import { superviseDiscord } from "../discord_reconnect.ts";
import { fixture } from "./discord_connection.ts";
import { check, frame, initial } from "./discord_session.ts";

export const receiverLost = 79;

// A single timer turn does not guarantee that socket dispatch and the
// durable command decision have both completed. Never resend the frame.
async function observeFrame(
  outcomes: string[],
  send: () => void,
  expected: string,
) {
  const index = outcomes.length;
  const deadline = performance.now() + 3000;
  send();
  while (outcomes.length === index && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (outcomes[index] !== expected) {
    throw Error(
      "Expected " + expected + " but received " +
        (outcomes[index] ?? "no outcome"),
    );
  }
}

// The process exits before closing the first socket. Only SQLite carries
// the attempt across this boundary. Virtual time makes the deadline exact.
function paced(env: ReturnType<typeof fixture>) {
  const { s, options } = env;
  let now = 1000,
    wake: (() => void) | undefined,
    release: (() => boolean) | undefined;
  const receiver = superviseDiscord(
    s.q,
    s.worker,
    s.inbox,
    s.options,
    options,
    {
      minMs: 10,
      maxMs: 50,
      windowMs: 100,
      attempts: 2,
      permit: () => true,
      ready(approve) {
        release = approve;
      },
    },
    {
      now: () => now,
      jitter: () => 0,
      schedule(fn, ms) {
        check(ms > 0 && !wake);
        wake = fn;
        return () => {
          wake = undefined;
        };
      },
    },
  );
  return {
    status: receiver.status,
    release: () => release?.(),
    advance(t: number) {
      const next = wake;
      check(next);
      wake = undefined;
      now = t;
      next();
    },
  };
}

export async function receiverChild(path: string, compete: boolean) {
  const env = fixture(30000, path);
  const { s, peers, connections, owner, outcomes } = env;
  try {
    if (compete) {
      const current = connections.connect();
      check(!current && !peers.length);
      // Receiver exclusivity cannot block writes from a separate controller.
      check(s.q.requestMode("paused"));
      return;
    }
    const current = paced(env);
    check(current.status().state === "connecting");
    await observeFrame(outcomes, () => peers[0].greet(), "ready");
    check(current.release());
    s.fake.text = "/pause";
    await observeFrame(outcomes, () => peers[0].receive(frame(2)), "accepted");
    check(s.inbox.outcome(initial) === "accepted" && s.q.mode() === "paused");
    // Deliberately leave the live receiver and its reservation open.
    Deno.exit(receiverLost);
  } finally {
    owner.abort();
    s.close();
  }
}

export async function exerciseReceiver(
  path: string,
  run: (step: string, code: number) => Promise<void>,
) {
  const env = fixture(30000, path);
  const { s, owner, connections, peers, outcomes } = env;
  try {
    const first = connections.connect();
    check(first);
    await observeFrame(outcomes, () => peers[0].greet(), "ready");
    check(first.release());
    await run("receiver-compete", 0);
    check(s.q.mode() === "paused" && peers[0].readyState === 1);
    first.close();
    check(s.q.requestMode("running"));
    await run("receiver-crash", receiverLost);
    check(s.q.mode() === "paused" && s.inbox.outcome(initial) === "accepted");
    check(s.q.requestMode("running"));
    const fresh = paced(env);
    check(fresh.status().nextAt === 1010 && peers.length === 1);
    fresh.advance(1009);
    check(fresh.status().nextAt === 1010 && peers.length === 1);
    fresh.advance(1010);
    check(fresh.status().state === "connecting" && Number(peers.length) === 2);
    await observeFrame(outcomes, () => peers[1].greet(), "ready");
    await observeFrame(
      outcomes,
      () => peers[1].receive(frame(2, undefined, { id: "101" })),
      "unconfirmed",
    );
    check(s.inbox.outcome({ ...initial, messageId: "101" }) === "unconfirmed");
    check(fresh.release());
    s.fake.text = "/pause";
    await observeFrame(outcomes, () => peers[1].receive(frame(3)), "duplicate");
    check(
      s.fake.calls === 0 && s.q.mode() === "running" &&
        s.inbox.outcome(initial) === "accepted",
    );
  } finally {
    owner.abort();
    s.close();
  }
}
