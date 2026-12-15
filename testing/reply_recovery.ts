import { discordCreationClient } from "../discord_creation_client.ts";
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
export const receiptLost = 82;
export const commandLost = 79;
export const queryLost = 80;
const notice = {
  source: "live",
  event: "create",
  accountId: target.accountId,
  guildId: target.guildId,
  channelId: target.threadId,
  generation: 1,
  messageId: requestId,
  actorId: "55",
} as const;
function syntheticInputs(
  remote: DiscordFixture,
  child: boolean,
  grant: "view" | "emergency",
): DiscordInputs {
  return {
    respond: true,
    timeoutMs: 3000,
    target: () => target,
    directory: () => ({
      users: new Map([["55", [grant]]]),
      groups: new Map([["66", [grant]]]),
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
            content: "/" + (grant === "view" ? "status" : "emergency"),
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
}

export async function exerciseCommand(
  local: string,
  delivery: string,
  child: boolean,
  grant: "view" | "emergency" = "emergency",
) {
  const q = new Queue(local), db = new DatabaseSync(delivery);
  try {
    const inbox = new DiscordInbox(db),
      threads = inbox.delivery.threads,
      remote = new DiscordFixture();
    const request = () =>
      receiveDiscord(
        q,
        new Worker(q, new MockGVisor()),
        inbox,
        syntheticInputs(remote, child, grant),
        notice,
        new AbortController().signal,
      );
    if (child) {
      check(threads.import(fixture.legacy, fixture.candidate).ok);
      check(threads.switchOwner(issue, "legacy", 0));
      check(q.receive(opened(issue)));
      inbox.finish = (_n, result) => {
        if (grant === "view") {
          check(result === "status" && q.mode() === "running");
          Deno.exit(queryLost);
        }
        check(result === "accepted" && q.mode() === "emergency");
        Deno.exit(commandLost);
      };
      await request();
      throw Error("Expected interruption after command");
    }
    // The receiver exited before acknowledging either request. Even
    // without any outgoing post, the verified route survived the crash.
    check(
      inbox.matches(target) && !inbox.matches({ ...target, threadId: "99" }),
    );
    check(!db.prepare("SELECT 1 FROM discord_posts").get());
    if (grant === "view") {
      check(q.mode() === "running" && inbox.outcome(notice) === "unconfirmed");
      const audits = q.audits().length;
      check(audits > 0 && !inbox.hasStagedReplies());
      check((await request()).kind === "duplicate");
      check(q.audits().length === audits && !remote.calls.length);
      check(threads.switchOwner(issue, "steward", 1));
      return;
    }
    check(q.mode() === "emergency" && inbox.outcome(notice) === "unconfirmed");
    check(!threads.switchOwner(issue, "steward", 1));
    const audits = q.audits().length, revision = q.modeRevision();
    check(inbox.recoverDecisions(q).accepted === 1);
    check(inbox.outcome(notice) === "accepted");
    check((await request()).kind === "duplicate");
    check(
      q.modeRevision() === revision && q.audits().length === audits &&
        !remote.calls.length,
    );
    check(threads.switchOwner(issue, "steward", 1));
  } finally {
    db.close();
    q.close();
  }
}

// The synthetic provider records the full response in a separate file before
// terminating the sender. No catch, finalizer or release runs in the child.
export async function exerciseReply(
  local: string,
  external: string,
  child: boolean,
  afterReceipt = false,
) {
  const q = new Queue(local),
    db = new DatabaseSync(local),
    provider = new DatabaseSync(external);
  const inbox = new DiscordInbox(db),
    store = inbox.delivery,
    remote = new DiscordFixture();
  const signal = new AbortController().signal;
  const inputs = syntheticInputs(remote, child, "view");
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
              if (
                !afterReceipt && row.message_reference?.message_id === requestId
              ) {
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
        notice,
        signal,
      );
      check(result.kind === "status");
      if (afterReceipt) {
        const confirm = store.confirm.bind(store);
        store.confirm = (intent, receipt) => {
          check(confirm(intent, receipt));
          Deno.exit(receiptLost);
        };
      }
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
export const creationLost = 81;
// The synthetic remote commits to a different file from the local delivery
// registry. Terminate before returning, bypassing all in-process cleanup.
export async function exerciseCreation(
  local: string,
  external: string,
  child: boolean,
) {
  const q = new Queue(local),
    db = new DatabaseSync(local),
    provider = new DatabaseSync(external);
  try {
    const store = new DiscordInbox(db).delivery;
    const updatedAt = "2026-12-01T12:00:00Z";
    if (child) {
      provider.exec("CREATE TABLE created(intent TEXT, thread TEXT)");
      const event = {
        issue,
        assigned: false,
        state: "open" as const,
        updatedAt,
      };
      check(
        q.github.observe({
          ...event,
          action: "opened",
          delivery: "fixture-new",
        }),
      );
      check(
        q.github.confirm(issue, 1, "normal", { ...event, author: "User" }) ===
          "queued",
      );
    }
    let writes = 0;
    const origin = "https://journal.invalid";
    const { account, accountId, channel, channelId, thread, guildId } = target;
    const plan = {
      issue,
      account,
      channel,
      thread,
      accountId,
      guildId,
      channelId,
      version: updatedAt,
      intakeRevision: 1,
    };
    const authority = discordCreationClient(origin, () => plan, async (req) => {
      if (req.method === "POST") {
        writes++;
        check(child);
        const { intent } = await req.json();
        provider.prepare("INSERT INTO created VALUES(?,?)").run(
          JSON.stringify(intent),
          target.threadId,
        );
        Deno.exit(creationLost);
      }
      const rows = provider.prepare("SELECT * FROM created").all();
      check(rows.length <= 1);
      const nonce = req.headers.get("X-Steward-Nonce");
      const attempt = new URL(req.url).pathname.split("/").at(-1);
      return Response.json(
        rows.length
          ? {
            nonce,
            intent: JSON.parse(String(rows[0].intent)),
            state: "created",
            threadId: rows[0].thread,
          }
          : {
            nonce,
            intent: {
              ...plan,
              key: "Floorp-Projects/Floorp/issues/" + issue + "/discord",
              attempt,
              authority: origin,
            },
            state: "available",
          },
      );
    }, 1500);
    const run = () =>
      store.creations.provision(
        q,
        issue,
        authority,
        new AbortController().signal,
      );
    if (child) {
      await run();
      throw Error("Expected interruption after creation");
    }
    check(store.waiting() && !store.creations.target(issue));
    check(await run() === "ready" && await run() === "ready");
    check(
      !writes && !store.waiting() &&
        store.creations.target(issue)?.threadId === target.threadId,
    );
    check(provider.prepare("SELECT count(*) AS n FROM created").get()?.n === 1);
  } finally {
    provider.close();
    db.close();
    q.close();
  }
}
