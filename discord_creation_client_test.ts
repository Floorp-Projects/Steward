import { DatabaseSync } from "node:sqlite";
import { discordCreationClient } from "./discord_creation_client.ts";
import type { Creation } from "./discord_creation.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { Queue } from "./queue.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import { eq, issue, signal, start, updatedAt } from "./testing/signed_case.ts";
import { target } from "./testing/services.ts";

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
for (const outcome of ["created", "fenced"] as const) {
  Deno.test(
    "Discord 作成クライアントは応答喪失と再起動を越えて元の試行だけを照合 " +
      outcome,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path),
        db = new DatabaseSync(path),
        store = new DiscordDeliveryStore(db);
      const writes: Creation[] = [], challenges = new Set<string>();
      let variant = "hidden", requests = 0, invalid = false;
      const send = async (req: Request) => {
        requests++;
        const nonce = req.headers.get("X-Steward-Nonce");
        const attempt = new URL(req.url).pathname.split("/").at(-1)!;
        const intent = {
          ...plan,
          key: "Floorp-Projects/Floorp/issues/" + issue + "/discord",
          attempt,
          authority: origin,
        };
        if (
          req.url !==
            origin + "/v1/discord/threads/" + issue + "/attempts/" + attempt ||
          req.redirect !== "error" || req.credentials !== "omit" ||
          req.cache !== "no-store" || req.headers.has("authorization")
        ) invalid = true;
        if (req.method === "POST") {
          const body = await req.json();
          if (
            nonce || Object.keys(body).join() !== "intent" ||
            JSON.stringify(body.intent) !== JSON.stringify(intent)
          ) invalid = true;
          writes.push(body.intent);
          if (outcome === "created") throw Error("Lost after commit");
          return Response.json({ state: "created", threadId: target.threadId });
        }
        if (
          !nonce || req.method !== "GET" || req.body || challenges.has(nonce)
        ) invalid = true;
        challenges.add(nonce!);
        if (!writes.length || attempt !== writes[0].attempt) {
          return Response.json({ nonce, intent, state: "available" });
        }
        const proof = {
          nonce,
          intent,
          state: outcome,
          ...(outcome === "created" ? { threadId: target.threadId } : {}),
        };
        switch (variant) {
          case "hidden":
            return new Response(null, { status: 404 });
          case "duplicate":
            return new Response(
              '{"state":"available",' + JSON.stringify(proof).slice(1),
              { headers: { "content-type": "application/json" } },
            );
          case "nonce":
            return Response.json({ ...proof, nonce: "old" });
          case "extra":
            return Response.json({ ...proof, extra: true });
          case "conflict":
            return Response.json({
              ...proof,
              state: "fenced",
              threadId: target.threadId,
            });
          case "target":
            return Response.json({
              ...proof,
              intent: { ...intent, channelId: "99" },
            });
          case "origin":
            return Response.json({
              ...proof,
              intent: { ...intent, authority: "https://other.invalid" },
            });
          case "old":
            return Response.json({
              ...proof,
              intent: { ...intent, attempt: crypto.randomUUID() },
            });
          case "same":
            return Response.json({
              ...proof,
              state: "created",
              threadId: accountId,
            });
          case "available":
            return Response.json({ nonce, intent, state: "available" });
          default:
            return Response.json(proof);
        }
      };
      const run = (base = origin) =>
        store.creations.provision(
          q,
          issue,
          discordCreationClient(base, () => plan, send),
          signal,
        );
      try {
        await start(q);
        eq(await run(), "uncertain");
        eq(writes.length, 1);
        eq(store.creations.target(issue), null);
        q.close();
        db.close();
        const copy = { path, digest: snapshotDigest(path) };
        eq((await inspectDiscord(copy, copy))?.creations.pending, 1);
        q = new Queue(path);
        db = new DatabaseSync(path);
        store = new DiscordDeliveryStore(db);
        const before = requests;
        eq(await run("https://other.invalid"), "held");
        eq(requests, before);
        for (
          variant of [
            "duplicate",
            "nonce",
            "extra",
            "conflict",
            "target",
            "origin",
            "old",
            "same",
            "available",
          ]
        ) {
          eq(await run(), "uncertain");
          eq(store.creations.pending(), true);
          eq(writes.length, 1);
        }
        variant = "valid";
        eq(await run(), outcome === "created" ? "ready" : "fenced");
        eq(writes.length, 1);
        eq(store.creations.pending(), false);
        if (outcome === "created") {
          eq(await run(), "ready");
          eq(store.creations.target(issue)?.threadId, target.threadId);
          eq(writes.length, 1);
        } else {
          eq(await run(), "uncertain");
          eq(writes.length, 2);
          eq(writes[0].key, writes[1].key);
          eq(writes[0].attempt === writes[1].attempt, false);
        }
        eq(invalid, false);
      } finally {
        if (db.isOpen) {
          db.close();
          q.close();
        }
        Deno.removeSync(path);
      }
    },
  );
}
