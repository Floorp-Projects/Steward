import { DatabaseSync } from "node:sqlite";
import {
  DiscordInbox,
  type DiscordInputs,
  receiveDiscord,
} from "../discord_intake.ts";
import { Queue } from "../queue.ts";
import { MockGVisor, Worker } from "../worker.ts";
import { opened } from "../demo.ts";
import { deliverServices } from "../service_delivery.ts";
import fixture from "../legacy.synthetic.json" with { type: "json" };
import { DiscordFixture, messages, target } from "./services.ts";

function check(v: unknown): asserts v {
  if (!v) throw Error("Discord process recovery mismatch");
}
const { issue } = target;
const requestId = "999";
export const replyLost = 75;

// The synthetic provider records the full response in a separate file before
// terminating the sender. No catch, finalizer or release runs in the child.
export async function exerciseReply(
  local: string,
  external: string,
  child: boolean,
) {
  const q = new Queue(local),
    db = new DatabaseSync(local),
    provider = new DatabaseSync(external);
  const inbox = new DiscordInbox(db),
    store = inbox.delivery,
    remote = new DiscordFixture();
  const signal = new AbortController().signal;
  const inputs: DiscordInputs = {
    respond: true,
    timeoutMs: 3000,
    target: () => target,
    directory: () => ({
      users: new Map([["55", ["view"]]]),
      groups: new Map([["66", ["view"]]]),
    }),
    request: (req) => {
      check(child && req.method === "GET");
      const user = { id: "55", bot: false };
      if (req.url === messages + "/" + requestId) {
        return Promise.resolve(
          Response.json({
            id: requestId,
            channel_id: target.threadId,
            author: user,
            type: 0,
            edited_timestamp: null,
            content: "/status",
            attachments: [],
          }),
        );
      }
      if (req.url.endsWith("/guilds/22/members/55")) {
        return Promise.resolve(Response.json({ user, roles: ["66"] }));
      }
      return remote.request(req);
    },
  };
  const deliver = () =>
    deliverServices(
      q,
      {
        discord: {
          store,
          reviewed: () => child ? target : null,
          ...child ? { replies: { inbox, inputs } } : {},
          request: async (req) => {
            check(child || req.method === "GET");
            const response = await remote.request(req);
            if (req.method === "POST") {
              const row = remote.rows.at(-1)!;
              provider.prepare("INSERT INTO synthetic_posts VALUES(?,?)").run(
                row.id,
                JSON.stringify(row),
              );
              if (row.message_reference?.message_id === requestId) {
                Deno.exit(replyLost);
              }
            }
            return response;
          },
        },
      },
      signal,
      "discord",
    );
  try {
    if (child) {
      provider.exec(
        "CREATE TABLE synthetic_posts(id TEXT PRIMARY KEY, body TEXT NOT NULL)",
      );
      check(store.threads.import(fixture.legacy, fixture.candidate).ok);
      check(store.threads.switchOwner(issue, "legacy", 0));
      check(q.receive(opened(issue)));
      await deliver();
      const result = await receiveDiscord(
        q,
        new Worker(q, new MockGVisor()),
        inbox,
        inputs,
        {
          source: "live",
          event: "create",
          accountId: target.accountId,
          guildId: target.guildId,
          channelId: target.threadId,
          generation: 1,
          messageId: requestId,
          actorId: "55",
        },
        signal,
      );
      check(result.kind === "status");
      await deliver();
      throw Error("Expected interruption after reply");
    }
    const pending = () => q.outbox.pending("discord");
    check(
      pending().length === 1 && pending()[0].uncertain &&
        pending()[0].event === "reply",
    );
    check(!store.threads.switchOwner(issue, "steward", 1));
    // Missing visibility is not proof of absence, even after process death.
    await deliver();
    check(
      pending()[0].uncertain && !store.threads.switchOwner(issue, "steward", 1),
    );
    remote.rows = provider.prepare("SELECT body FROM synthetic_posts").all()
      .map((r) => JSON.parse(String(r.body)));
    check(
      remote.rows.length === 2 &&
        remote.rows.filter((r) => r.message_reference?.message_id === requestId)
            .length === 1,
    );
    await deliver();
    check(!pending().length && store.threads.switchOwner(issue, "steward", 1));
    check(store.threads.switchOwner(issue, "legacy", 2));
    await deliver();
    check(!pending().length && remote.calls.every((r) => r.method === "GET"));
  } finally {
    db.close();
    q.close();
    provider.close();
  }
}
