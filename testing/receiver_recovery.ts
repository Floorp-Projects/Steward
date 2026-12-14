import { fixture } from "./discord_connection.ts";
import { check, frame, initial } from "./discord_session.ts";

export const receiverLost = 79;

export async function receiverChild(path: string, compete: boolean) {
  const { s, peers, connections, owner } = fixture(30000, path);
  try {
    const current = connections.connect();
    if (compete) {
      check(!current && !peers.length);
      // Receiver exclusivity cannot block writes from a separate controller.
      check(s.q.requestMode("paused"));
      return;
    }
    check(current);
    peers[0].greet();
    await Promise.resolve();
    check(current.release());
    s.fake.text = "/pause";
    peers[0].receive(frame(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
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
  const { s, owner, connections, peers } = fixture(30000, path);
  try {
    const first = connections.connect();
    check(first);
    peers[0].greet();
    await Promise.resolve();
    check(first.release());
    await run("receiver-compete", 0);
    check(s.q.mode() === "paused" && peers[0].readyState === 1);
    first.close();
    check(s.q.requestMode("running"));
    await run("receiver-crash", receiverLost);
    check(s.q.mode() === "paused" && s.inbox.outcome(initial) === "accepted");
    check(s.q.requestMode("running"));
    const fresh = connections.connect();
    check(fresh);
    peers[1].greet();
    await Promise.resolve();
    peers[1].receive(frame(2, undefined, { id: "101" }));
    check(s.inbox.outcome({ ...initial, messageId: "101" }) === "unconfirmed");
    check(fresh.release());
    s.fake.text = "/pause";
    peers[1].receive(frame(3));
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(
      s.fake.calls === 0 && s.q.mode() === "running" &&
        s.inbox.outcome(initial) === "accepted",
    );
  } finally {
    owner.abort();
    s.close();
  }
}
