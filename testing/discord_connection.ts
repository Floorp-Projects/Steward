import { initial, ready, room, setup } from "./discord_session.ts";
import { discordConnections } from "../discord_connection.ts";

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
export function fixture(timeoutMs = 3000, path = ":memory:", failOpen = false) {
  const s = setup(path),
    owner = new AbortController(),
    peers: Peer[] = [],
    outcomes: string[] = [];
  const options: Parameters<typeof discordConnections>[4] = {
    accountId: initial.accountId,
    guildId: initial.guildId,
    signal: owner.signal,
    generations: new Map([[initial.channelId, initial.generation], [
      room.channelId,
      room.generation,
    ]]),
    open: () => {
      if (failOpen) throw Error("Unavailable");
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
  };
  const connections = discordConnections(
    s.q,
    s.worker,
    s.inbox,
    s.options,
    options,
  );
  return { s, owner, peers, outcomes, connections, options };
}
