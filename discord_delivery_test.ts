import { DatabaseSync } from "node:sqlite";
import { opened, sample } from "./demo.ts";
import { deliverConfigured } from "./delivery.ts";
import { discordDelivery } from "./discord_delivery.ts";
import {
  DiscordDeliveryStore,
  type DiscordTarget,
} from "./discord_delivery_store.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { MockServices, NotSent, type Operation } from "./outbox.ts";
import { Queue } from "./queue.ts";

const target: DiscordTarget = {
  issue: 900001,
  account: "bot-1",
  channel: "channel-1",
  thread: "thread-1",
  generation: 1,
  accountId: "11",
  guildId: "22",
  channelId: "33",
  threadId: "44",
};
const { issue } = target;
const api = "https://discord.com/api/v10";
const messages = api + "/channels/44/messages";
const operation: Operation = {
  id: 1,
  issue,
  target: "discord",
  event: "blocked",
  generation: 0,
  uncertain: true,
  tries: 1,
  payload: JSON.stringify({
    job: { issue, stage: "blocked", hold: "spec", reason: "internal" },
  }),
};
const key = "Floorp/discord/900001/1";
Deno.test("空の SQLite から模擬サービスを介さずに継承と配信を初期化できる", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DiscordDeliveryStore(db);
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    eq(store.matches(target, true), false);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    eq(new DiscordDeliveryStore(db).matches(target, true), true);
  } finally {
    db.close();
  }
});
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
async function withheld(run: () => Promise<string> | string) {
  try {
    await run();
  } catch (e) {
    if (e instanceof NotSent) return;
    throw e;
  }
  throw Error("Expected no dispatch");
}

class DiscordFixture {
  calls: Request[] = [];
  posts: {
    content: string;
    nonce: string;
    enforce_nonce: boolean;
    allowed_mentions: unknown;
  }[] = [];
  rows: {
    id: string;
    content: string;
    channel_id: string;
    type: number;
    author: { id: string; bot: boolean };
  }[] = [];
  bot = { id: target.accountId, bot: true };
  channel = {
    id: "44",
    parent_id: "33",
    guild_id: "22",
    type: 11,
    thread_metadata: { archived: false, locked: false },
  };
  loseReply = false;
  hideRecent = false;
  candidate?: string;
  duringChannel = () => {};
  duringPost = () => {};
  allowed = true;
  destination: DiscordTarget | null = target;
  async request(req: Request) {
    this.calls.push(req);
    if (req.method === "POST" && req.url === messages) {
      const body = await req.json();
      this.posts.push(body);
      this.duringPost();
      const row = {
        id: String(100 + this.rows.length),
        type: 0,
        content: body.content,
        channel_id: "44",
        author: this.bot,
      };
      this.rows.push(row);
      if (this.loseReply) throw new NotSent("lost response after commit");
      return Response.json({ ...row, nonce: body.nonce });
    }
    if (req.method === "GET") {
      if (req.url === api + "/users/@me") return Response.json(this.bot);
      if (req.url === api + "/channels/44") {
        this.duringChannel();
        return Response.json(this.channel);
      }
      if (req.url === messages + "?limit=100") {
        return Response.json(this.hideRecent ? [] : this.rows);
      }
      const row = this.rows.find((r) => req.url === messages + "/" + r.id);
      if (row) return Response.json(row);
    }
    return new Response(null, { status: 404 });
  }
}
type Context = {
  q: Queue;
  remote: DiscordFixture;
  registry: MockServices;
  store: DiscordDeliveryStore;
  adapter: ReturnType<typeof discordDelivery>;
  restart: () => void;
};
function scenario(name: string, run: (ctx: Context) => Promise<void>) {
  Deno.test(name, async () => {
    Deno.mkdirSync(".test", { recursive: true });
    const local = Deno.makeTempFileSync({ dir: ".test" });
    const shared = Deno.makeTempFileSync({ dir: ".test" });
    const remote = new DiscordFixture();
    let db: DatabaseSync;
    function open() {
      const registry = new MockServices(shared);
      db = new DatabaseSync(shared);
      const store = new DiscordDeliveryStore(db);
      const q = new Queue(local, 1);
      const adapter = discordDelivery(store, {
        request: (req) => remote.request(req),
        reviewed: () => remote.destination,
        candidate: () => remote.candidate,
        canPublish: () => remote.allowed && q.mode() !== "emergency",
      }, registry);
      return { q, store, adapter, registry };
    }
    function close() {
      ctx.registry.close();
      db.close();
      ctx.q.close();
    }
    const ctx: Context = {
      ...open(),
      remote,
      restart: () => {
        close();
        Object.assign(ctx, open());
      },
    };
    try {
      eq(ctx.registry.threads.import(data.legacy, data.candidate).ok, true);
      eq(ctx.registry.switchOwner(issue, "legacy", 0), true);
      await run(ctx);
      for (const req of remote.calls) {
        eq(req.credentials, "omit");
        eq(req.redirect, "error");
        eq(req.headers.has("Authorization"), false);
        eq(
          req.method === "GET" ||
            (req.method === "POST" && req.url === messages),
          true,
        );
      }
    } finally {
      close();
      Deno.removeSync(local);
      Deno.removeSync(shared);
    }
  });
}

scenario(
  "既存スレッドは状態とレビュー依頼の定型文だけを一度投稿、継承内容は維持",
  async (s) => {
    const { q, remote } = s;
    const saved = JSON.stringify(s.store.threads.get(issue));
    q.receive(opened(issue));
    q.release(q.claim()!, "internal/checkpoint", {
      stage: "qa",
      sha: sample.sha,
    });
    q.expect(issue, sample.sha, sample.run);
    eq(
      q.result(issue, { ...sample, evidence: { note: "internal @here" } }),
      "review",
    );
    await q.outbox.drainAsync(s.adapter);
    await q.outbox.drainAsync(s.adapter);
    eq(q.outbox.pending().length, 0);
    eq(remote.posts.length, 4);
    eq(
      remote.posts.filter((p) => p.content.includes("レビューをお願いします"))
        .length,
      1,
    );
    eq(JSON.stringify(remote.posts).includes("internal"), false);
    eq(JSON.stringify(remote.posts).includes(sample.sha), false);
    eq(new Set(remote.posts.map((p) => p.nonce)).size, 4);
    for (const p of remote.posts) {
      eq(p.enforce_nonce, true);
      eq(
        JSON.stringify(p.allowed_mentions),
        '{"parse":[],"replied_user":false}',
      );
    }
    eq(JSON.stringify(s.store.threads.get(issue)), saved);
  },
);

scenario(
  "実際の配信経路で GET 中に緊急停止・復帰を挟んだ古い予約は再確認する",
  async (s) => {
    const { q, remote, store } = s;
    q.receive(opened(issue));
    const drain = () =>
      deliverConfigured(q, (canPublish) => ({
        discord: discordDelivery(store, {
          request: (req) => remote.request(req),
          reviewed: () => remote.destination,
          canPublish,
        }),
      }), new AbortController().signal);
    remote.duringChannel = () => {
      q.setMode("emergency");
      q.setMode("running");
    };
    await drain();
    eq(remote.posts.length, 0);
    eq(
      q.outbox.pending().find((op) => op.target === "discord")?.uncertain,
      false,
    );
    remote.duringChannel = () => {};
    await drain();
    eq(remote.posts.length, 1);
    eq(
      q.outbox.pending().every((op) =>
        op.target !== "discord" && op.tries === 0
      ),
      true,
    );
  },
);

scenario(
  "QA 失敗と result の二つの予約から上限通知は一度だけ、仕様判断も自由記述を含めない",
  async (s) => {
    const { q, remote } = s;
    q.receive(opened(issue));
    q.release(q.claim()!, "internal", { stage: "qa", sha: sample.sha });
    q.expect(issue, sample.sha, sample.run);
    eq(q.result(issue, { ...sample, qa: "failed" }), "blocked");
    eq(q.resume(issue, "change", "internal"), true);
    q.release(q.claim()!, "internal", {
      stage: "blocked",
      hold: "spec",
      reason: "internal",
    });
    await q.outbox.drainAsync(s.adapter);
    eq(q.outbox.pending().length, 0);
    eq(remote.posts.filter((p) => p.content.includes("試行上限")).length, 1);
    eq(remote.posts.filter((p) => p.content.includes("仕様の判断")).length, 1);
    eq(JSON.stringify(remote.posts).includes("internal"), false);
  },
);

scenario(
  "応答喪失・切り戻し・再起動後も旧世代は照合だけ。空の履歴や別投稿は未送信の証拠にならない",
  async (s) => {
    const { remote } = s;
    s.q.receive(opened(issue));
    remote.loseReply = true;
    const owner: boolean[] = [];
    remote.duringPost = () =>
      owner.push(s.registry.switchOwner(issue, "steward", 1));
    await s.q.outbox.drainAsync(s.adapter);
    eq(owner.join(), "false");
    const [lost] = s.q.outbox.pending();
    eq(lost.uncertain, true);
    eq(remote.posts.length, 1);
    eq(s.registry.switchOwner(issue, "steward", 1), true);
    s.restart();
    const original = remote.rows[0];
    for (
      const rows of [
        [],
        [{ ...original, author: { bot: true, id: "99" } }],
        [{ ...original, channel_id: "55" }],
        [{ ...original, content: "different" }],
        [original, { ...original, id: "101" }],
      ]
    ) {
      remote.rows = rows;
      await s.q.outbox.drainAsync(s.adapter);
      eq(s.q.outbox.pending()[0].tries, 1);
      eq(s.q.outbox.retry(lost.id), 0);
      eq(remote.posts.length, 1);
    }
    remote.rows = [original];
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.q.outbox.pending().length, 0);
    const operationKey = "Floorp/discord/" + issue + "/" + lost.id;
    eq(await s.adapter.apply(operationKey, lost), "discord/44/100");
    eq(s.registry.switchOwner(issue, "legacy", 2), true);
    s.restart();
    eq(await s.adapter.apply(operationKey, lost), "discord/44/100");
    eq(remote.posts.length, 1);
  },
);

scenario(
  "別アカウント・宛先・世代・停止・担当変更・アーカイブ済みを送信直前まで検査",
  async (s) => {
    const { adapter, remote } = s;
    for (
      const destination of [
        null,
        { ...target, generation: 2 },
        { ...target, account: "bot-2" },
        { ...target, channel: "channel-2" },
        { ...target, thread: "thread-2" },
        { ...target, issue: issue + 1 },
        { ...target, threadId: "not numeric" },
      ]
    ) {
      remote.destination = destination;
      await withheld(() => adapter.apply(key, operation));
    }
    eq(remote.calls.length, 0);
    remote.destination = target;
    remote.bot = { id: "77", bot: true };
    await withheld(() => adapter.apply(key, operation));
    remote.bot = { id: "11", bot: true };
    const initial = remote.channel;
    for (
      const patch of [
        { parent_id: "66" },
        { guild_id: "88" },
        { id: "99" },
        { type: 0 },
        { thread_metadata: { archived: true, locked: false } },
      ]
    ) {
      remote.channel = { ...initial, ...patch };
      await withheld(() => adapter.apply(key, operation));
    }
    remote.channel = initial;
    remote.duringChannel = () => {
      remote.destination = null;
    };
    await withheld(() => adapter.apply(key, operation));
    remote.destination = target;
    remote.duringChannel = () => s.q.setMode("emergency");
    await withheld(() => adapter.apply(key, operation));
    s.q.setMode("running");
    remote.duringChannel = () => {
      s.registry.switchOwner(issue, "steward", 1);
      s.registry.switchOwner(issue, "legacy", 2);
    };
    await withheld(() => adapter.apply(key, operation));
    eq(s.store.threads.get(issue)?.generation, 3);
    eq(remote.posts.length, 0);
  },
);

scenario(
  "履歴の対象外となった送信は運用者の候補 ID を読み戻し、本人・宛先・本文を確認",
  async (s) => {
    const { remote } = s;
    s.q.receive(opened(issue));
    remote.loseReply = true;
    await s.q.outbox.drainAsync(s.adapter);
    remote.hideRecent = true;
    remote.rows.push({ ...remote.rows[0], id: "200", content: "different" });
    s.restart();
    for (const candidate of [undefined, "200", "999", "invalid"]) {
      remote.candidate = candidate;
      await s.q.outbox.drainAsync(s.adapter);
      eq(s.q.outbox.pending()[0].uncertain, true);
    }
    remote.candidate = "100";
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.q.outbox.pending().length, 0);
    eq(remote.posts.length, 1);
  },
);

scenario(
  "通知対象外の内部状態は再起動後もローカルの除外記録だけで処理し、機密案件は拒否",
  async (s) => {
    const internal = { ...operation, event: "session" };
    eq(await s.adapter.apply(key, internal), "discord/suppressed/1");
    s.restart();
    eq((await s.adapter.lookup(key, internal)).kind, "confirmed");
    eq((await s.adapter.lookup(key, operation)).kind, "unknown");
    await withheld(() =>
      s.adapter.apply("Floorp/discord/900001/2", {
        ...operation,
        id: 2,
        payload: JSON.stringify({
          job: { issue, stage: "blocked", hold: "security" },
        }),
      })
    );
    eq(s.remote.calls.length, 0);
  },
);

scenario(
  "同じキーへの並行送信、切替後の旧予約と同じキーの内容変更は既送信を再生しない",
  async (s) => {
    await Promise.allSettled([
      s.adapter.apply(key, operation),
      s.adapter.apply(key, operation),
    ]);
    eq(s.remote.posts.length, 1);
    eq((await s.adapter.lookup(key, operation)).kind, "confirmed");
    eq(
      (await s.adapter.lookup(key, {
        ...operation,
        payload: operation.payload.replace("internal", "changed"),
      })).kind,
      "unknown",
    );
    eq(s.registry.switchOwner(issue, "steward", 1), true);
    eq(s.registry.switchOwner(issue, "legacy", 2), true);
    const nextKey = "Floorp/discord/900001/2", next = { ...operation, id: 2 };
    await withheld(() => s.adapter.apply(nextKey, next));
    s.remote.destination = { ...target, generation: 3 };
    eq(await s.adapter.apply(nextKey, next), "discord/44/101");
    eq(s.remote.posts.length, 2);
  },
);
