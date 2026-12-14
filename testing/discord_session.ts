import { discordGateway } from "../discord_gateway.ts";
import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import {
  DiscordInbox,
  type DiscordInputs,
  type DiscordNotice,
  receiveDiscord,
} from "../discord_intake.ts";
import fixture from "../legacy.synthetic.json" with { type: "json" };
import { Queue } from "../queue.ts";
import { target } from "./services.ts";
import { MockGVisor, Worker } from "../worker.ts";
const grants = [
  "view",
  "pause",
  "resume",
  "priority",
  "handoff",
  "reinvestigate",
  "emergency",
] as const;
const { issue } = target;
const initial: DiscordNotice = {
  source: "live",
  event: "create",
  messageId: "100",
  actorId: "55",
  accountId: target.accountId,
  guildId: target.guildId,
  channelId: target.threadId,
  generation: target.generation,
};
const room = {
  accountId: target.accountId,
  guildId: target.guildId,
  channelId: "77",
  generation: 1,
};
const priority = "優先度 #" + issue + " 1";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Discord intake contract mismatch");
}
function setup(path = ":memory:", host = new MockGVisor()) {
  const db = new DatabaseSync(path), inbox = new DiscordInbox(db);
  const q = new Queue(path), worker = new Worker(q, host);
  if (!inbox.delivery.threads.get(issue)) {
    check(inbox.delivery.threads.import(fixture.legacy, fixture.candidate).ok);
    check(inbox.delivery.threads.switchOwner(issue, "legacy", 0));
    check(q.receive(opened(issue)));
  }
  let serial = 100;
  const user = { id: "55", bot: false };
  const directory = {
    users: new Map([[user.id, grants]]),
    groups: new Map([["66", grants]]),
  };
  const fake = {
    channel: {
      id: target.threadId,
      parent_id: target.channelId,
      guild_id: target.guildId,
      type: 11,
      thread_metadata: { archived: false, locked: false },
    },
    member: { user, roles: ["66"] },
    bot: { id: target.accountId, bot: true },
    message: {
      author: user,
      type: 0,
      edited_timestamp: null,
      attachments: [],
    } as Record<string, unknown>,
    text: "",
    calls: 0,
    reads: 0,
    beforeMember: () => {},
    beforeLatest: () => {},
  };
  const options: DiscordInputs = {
    timeoutMs: 3000,
    target: () => target,
    emergency: room,
    directory: () => directory,
    request(req) {
      check(
        req.method === "GET" && req.credentials === "omit" &&
          req.redirect === "error" && !req.headers.has("authorization"),
      );
      const url = new URL(req.url);
      check(
        url.origin === "https://discord.com" &&
          url.pathname.startsWith("/api/v10/"),
      );
      fake.calls++;
      const p = url.pathname.slice(8);
      if (p === "/users/@me") return Promise.resolve(Response.json(fake.bot));
      if (p === "/guilds/22/members/55") {
        fake.beforeMember();
        return Promise.resolve(Response.json(fake.member));
      }
      if (p === "/channels/44") {
        return Promise.resolve(Response.json(fake.channel));
      }
      if (p === "/channels/77") {
        return Promise.resolve(
          Response.json({ id: "77", guild_id: "22", type: 0 }),
        );
      }
      const parts = /^\/channels\/(44|77)\/messages\/(\d+)$/.exec(p);
      check(parts);
      if (++fake.reads === 2) fake.beforeLatest();
      return Promise.resolve(
        Response.json({
          id: parts[2],
          channel_id: parts[1],
          content: fake.text,
          ...fake.message,
        }),
      );
    },
  };
  const send = (
    text: string,
    change: Partial<DiscordNotice> = {},
    signal = new AbortController().signal,
  ) => {
    fake.text = text;
    fake.reads = 0;
    return receiveDiscord(q, worker, inbox, options, {
      ...initial,
      messageId: String(++serial),
      ...change,
    }, signal);
  };
  return {
    db,
    q,
    host,
    worker,
    inbox,
    options,
    send,
    directory,
    fake,
    close: () => {
      q.close();
      db.close();
    },
  };
}

const frame = (s: number, t = "MESSAGE_CREATE", patch: object = {}) => ({
  op: 0,
  s,
  t,
  d: {
    guild_id: initial.guildId,
    channel_id: initial.channelId,
    id: initial.messageId,
    type: 0,
    author: { id: initial.actorId },
    edited_timestamp: null,
    content: "/emergency",
    ...patch,
  },
});
const ready = frame(1, "READY", { user: { id: initial.accountId, bot: true } });
function gateway(s: ReturnType<typeof setup>, generation = initial.generation) {
  return discordGateway(s.q, s.worker, s.inbox, s.options, {
    accountId: initial.accountId,
    guildId: initial.guildId,
    generations: new Map([[initial.channelId, generation], [
      room.channelId,
      room.generation,
    ]]),
    signal: new AbortController().signal,
  });
}

export {
  check,
  frame,
  gateway,
  grants,
  initial,
  issue,
  priority,
  ready,
  room,
  setup,
};
