import { dashboardApi } from "./dashboard.ts";
import { createHash } from "node:crypto";
import { deliverServices } from "./service_delivery.ts";
import { DiscordFixture, messages, target } from "./testing/services.ts";
import { DatabaseSync } from "node:sqlite";
import { opened, sample } from "./demo.ts";
import { deliverConfigured } from "./delivery.ts";
import { discordDelivery } from "./discord_delivery.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { MockServices, NotSent, type Operation } from "./outbox.ts";
import { Queue } from "./queue.ts";

const { issue } = target;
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
Deno.test("予約前の書き込み競合だけ再試行し、投稿後の競合は再起動しても照合だけで確定する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" }), local = path + ".queue";
  const peer = new DatabaseSync(path), remote = new DiscordFixture();
  async function pass(
    phase: "commit-busy" | "before" | "after" | "missing" | "confirmed",
  ) {
    const q = new Queue(local), db = new DatabaseSync(path);
    try {
      const store = new DiscordDeliveryStore(db);
      db.exec("PRAGMA busy_timeout=0");
      if (phase === "before") {
        eq(store.threads.import(data.legacy, data.candidate).ok, true);
        eq(store.threads.switchOwner(issue, "legacy", 0), true);
        q.receive(opened(issue));
        peer.exec("BEGIN IMMEDIATE");
      } else if (phase === "commit-busy") {
        peer.exec("BEGIN; SELECT 1 FROM discord_posts");
      }
      const send = () =>
        deliverServices(
          q,
          {
            discord: {
              store,
              reviewed: () => target,
              request: (r) => remote.request(r),
            },
          },
          new AbortController().signal,
          "discord",
        );
      await send();
      if (phase === "before" || phase === "commit-busy") {
        eq(remote.calls.length, phase === "before" ? 2 : 4);
        eq(remote.posts.length, 0);
        eq(db.prepare("SELECT 1 FROM discord_posts").get(), undefined);
        const op = q.outbox.pending("discord")[0];
        eq(op.uncertain, false);
        eq(op.tries, 0);
      } else if (phase !== "confirmed") {
        eq(remote.posts.length, 1);
        eq(
          db.prepare("SELECT receipt FROM discord_posts").get()?.receipt,
          null,
        );
        const op = q.outbox.pending("discord")[0];
        eq(op.uncertain, true);
        eq(op.tries, 1);
      } else {
        await send();
        eq(remote.posts.length, 1);
        eq(q.outbox.pending("discord").length, 0);
      }
    } finally {
      q.close();
      db.close();
    }
  }
  try {
    await pass("before");
    peer.exec("ROLLBACK");
    await pass("commit-busy");
    peer.exec("ROLLBACK");
    remote.duringPost = () => peer.exec("BEGIN IMMEDIATE");
    await pass("after");
    peer.exec("ROLLBACK");
    remote.duringPost = () => {};
    remote.hideRecent = true;
    await pass("missing");
    remote.hideRecent = false;
    await pass("confirmed");
  } finally {
    peer.close();
    Deno.removeSync(path);
    Deno.removeSync(local);
  }
});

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
Deno.test("旧版の中断通知は当時の表示で照合し、改訂した文面で再投稿しない", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DiscordDeliveryStore(db), remote = new DiscordFixture();
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    const op = {
      ...operation,
      payload: JSON.stringify({
        job: {
          issue,
          stage: "blocked",
          hold: "interrupted",
          reason: "timeout",
        },
      }),
    };
    const hash = (data: unknown[]) =>
      createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const route = JSON.stringify([
      issue,
      target.account,
      target.channel,
      target.thread,
      1,
      "11",
      "22",
      "33",
      "44",
    ]);
    const old = "緊急停止しました。";
    const fingerprint = hash([key, op.event, op.payload, old, route]);
    const nonce = hash([key, 1]).slice(0, 24);
    db.prepare("INSERT INTO discord_routes VALUES(?,?,?,?,?)").run(
      issue,
      "11",
      "22",
      "33",
      "44",
    );
    db.prepare("INSERT INTO discord_posts VALUES(?,?,?,?,0,NULL)").run(
      key,
      issue,
      1,
      fingerprint,
    );
    remote.rows.push({
      id: "100",
      type: 0,
      channel_id: "44",
      author: remote.bot,
      content: "Floorp Steward (Bot) #" + issue + " · " + old + "\n`" + nonce +
        "`",
    });
    const adapter = discordDelivery(store, {
      request: (r) => remote.request(r),
      reviewed: () => target,
      canPublish: () => false,
    });
    eq((await adapter.lookup(key, op)).kind, "confirmed");
    eq(remote.posts.length, 0);
  } finally {
    db.close();
  }
});

Deno.test("配信台帳の再読込時に別スレッドや別種別の受領を採用せず、再送も行わない", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DiscordDeliveryStore(db), remote = new DiscordFixture();
    eq(store.threads.importInventory(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    const adapter = () =>
      discordDelivery(new DiscordDeliveryStore(db), {
        request: (r) => remote.request(r),
        reviewed: () => target,
        canPublish: () => true,
      });
    eq(await adapter().apply(key, operation), "discord/44/100");
    const calls = remote.calls.length;
    for (
      const receipt of [
        "discord/45/100",
        "discord/44/0",
        "discord/suppressed/1",
        "invalid",
      ]
    ) {
      db.prepare("UPDATE discord_posts SET receipt=?").run(receipt);
      eq((await adapter().lookup(key, operation)).kind, "unknown");
    }
    db.exec("UPDATE discord_posts SET receipt='discord/44/100'");
    for (const update of ["serial=2", "dispatching=1", "issue=900002"]) {
      db.exec("UPDATE discord_posts SET " + update);
      eq((await adapter().lookup(key, operation)).kind, "unknown");
      db.exec("UPDATE discord_posts SET serial=1,dispatching=0,issue=900001");
    }
    eq((await adapter().lookup(key, operation)).kind, "confirmed");
    eq(remote.calls.length, calls);
    eq(remote.posts.length, 1);
  } finally {
    db.close();
  }
});

Deno.test("投稿の読戻し中に登録済みの宛先が変われば受領を記録せず、元の宛先で再照合", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DiscordDeliveryStore(db), remote = new DiscordFixture();
    eq(store.threads.importInventory(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    let drift = true;
    const adapter = discordDelivery(store, {
      request: async (r) => {
        const res = await remote.request(r);
        if (drift && r.url === messages + "/100") {
          db.exec("UPDATE discord_routes SET thread='45'");
        }
        return res;
      },
      reviewed: () => target,
      canPublish: () => true,
    });
    const sent = await Promise.resolve(adapter.apply(key, operation)).catch(
      () => null,
    );
    eq(sent, null);
    eq(store.get(key)?.receipt, null);
    eq((await adapter.lookup(key, operation)).kind, "unknown");
    drift = false;
    db.exec("UPDATE discord_routes SET thread='44'");
    eq((await adapter.lookup(key, operation)).kind, "confirmed");
    eq(remote.posts.length, 1);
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

type Context = {
  local: string;
  q: Queue;
  remote: DiscordFixture;
  registry: MockServices;
  store: DiscordDeliveryStore;
  adapter: ReturnType<typeof discordDelivery>;
  restart: () => void;
};
function scenario(
  name: string,
  run: (ctx: Context) => void | Promise<void>,
  limit = 1,
) {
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
      const q = new Queue(local, limit);
      const adapter = discordDelivery(store, {
        request: (req) => remote.request(req),
        reviewed: () => remote.destination,
        candidate: () => remote.candidate,
        // This transport fixture exercises the public projection. The full
        // verifier and withdrawal races are exercised in formal_sources_test.
        verifyReview: (op) =>
          Promise.resolve(
            op.issue === issue && q.get(issue)?.stage === "review" &&
              q.get(issue)?.expected === sample.run,
          ),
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
      local,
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
  "中断と緊急停止を区別し、契約枠の保留には確認事項を付ける",
  async (s) => {
    for (
      const [index, reason] of [
        "role preparation timed out",
        "emergency",
        "quota",
      ].entries()
    ) {
      const op = {
        ...operation,
        id: index + 1,
        payload: JSON.stringify({
          job: {
            issue,
            stage: "blocked",
            reason,
            hold: reason === "quota" ? "quota" : "interrupted",
          },
        }),
      };
      await s.adapter.apply("Floorp/discord/" + issue + "/" + op.id, op);
      const text = s.remote.posts[index].content;
      eq(text.includes("緊急停止"), reason === "emergency");
      eq(text.includes("契約枠"), reason === "quota");
      eq(text.includes("role preparation"), false);
      eq(text.includes("中断"), index === 0);
    }
  },
);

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
    remote.destination = null;
    const original = remote.rows[0];
    remote.bot = { id: "99", bot: true };
    const priorCalls = remote.calls.length;
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.q.outbox.pending()[0].uncertain, true);
    eq(remote.calls.length, priorCalls + 1);
    eq(remote.calls.at(-1)?.url.endsWith("/users/@me"), true);
    remote.bot = original.author;
    for (
      const rows of [
        [],
        [{ ...original, author: { bot: true, id: "99" } }],
        [{ ...original, channel_id: "55" }],
        [{ ...original, content: "different" }],
        [{ ...original, guild_id: "88" }],
        [{ ...original, edited_timestamp: "2026-01-01T00:00:00Z" }],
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
    remote.destination = { ...target, generation: 3 };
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
scenario(
  "レビューの照合元が未設定なら配送先が正しくても投稿を見送る",
  async ({ q, store, remote }) => {
    q.receive(opened(issue));
    q.release(q.claim()!, "saved", { stage: "qa", sha: sample.sha });
    q.expect(issue, sample.sha, sample.run);
    eq(q.result(issue, sample), "review");
    const op = q.outbox.pending().find((o) =>
      o.event === "result" && o.target === "discord"
    )!;
    const adapter = discordDelivery(store, {
      request: (r) => remote.request(r),
      reviewed: () => remote.destination,
      canPublish: () => true,
    });
    await withheld(() =>
      adapter.apply("Floorp/discord/" + issue + "/" + op.id, {
        ...op,
        uncertain: true,
        tries: 1,
      })
    );
    eq(remote.posts.length, 0);
  },
);

scenario(
  "滞留は指定期間ごとに一度だけ。順位と作業版を変えず、応答消失後も再送しない",
  async (s) => {
    const q = s.q;
    q.receive(opened(issue));
    const revision = q.revision(issue);
    const now = new Date(Date.now() + 120000);
    eq(q.agingAlerts.scan(300, 20, 0, now).added, 0);
    eq(q.agingAlerts.scan(120, 20, 0, now).added, 1);
    eq(q.revision(issue), revision);
    eq(q.get(issue)?.priority, 3);
    eq(q.agingAlerts.scan(120, 20, 0, now).added, 0);
    await q.outbox.drainAsync(s.adapter);
    await q.outbox.drainAsync(s.adapter);
    eq(s.remote.posts.filter((p) => p.content.includes("未完了")).length, 1);
    eq(q.agingAlerts.scan(60, 20, 0, now).added, 1);
    s.remote.loseReply = true;
    await q.outbox.drainAsync(s.adapter);
    eq(q.outbox.pending("discord")[0].uncertain, true);
    s.restart();
    eq(s.q.agingAlerts.scan(60, 20, 0, now).added, 0);
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.remote.posts.filter((p) => p.content.includes("未完了")).length, 2);
    eq(s.q.outbox.pending("discord").length, 0);
  },
);

scenario(
  "機密・終了・未確認は滞留を通知せず、配信前の完了で撤回する",
  (s) => {
    const q = s.q;
    q.receive(opened(issue));
    q.receive(opened(issue + 1), false, "hidden", "security");
    q.receive(opened(issue + 2));
    q.observeHumanState(issue + 2, "closed", 2);
    q.receive(opened(issue + 3));
    q.github.observe({
      issue: issue + 3,
      delivery: "edited",
      action: "edited",
      updatedAt: "2026-01-02T00:00:00Z",
      assigned: false,
      state: "open",
    });
    const now = new Date(Date.now() + 120000);
    q.requestMode("paused");
    eq(q.agingAlerts.scan(60, 20, 0, now).added, 0);
    q.requestMode("running");
    eq(q.agingAlerts.scan(60, 20, 0, now).added, 1);
    q.observeHumanState(issue, "closed", 3);
    eq(q.outbox.pending("discord").some((op) => op.event === "aging"), false);
  },
);

scenario(
  "Discordで滞留の宛先を確認中に完了したら投稿しない",
  async ({ q, remote, store, adapter }) => {
    q.receive(opened(issue));
    await q.outbox.drainAsync(adapter);
    eq(q.agingAlerts.scan(60, 1, 0, new Date(Date.now() + 90000)).added, 1);
    let closed = false;
    remote.duringChannel = () => {
      closed = q.observeHumanState(issue, "closed", 1);
    };
    await deliverServices(q, {
      discord: {
        store,
        reviewed: () => target,
        request: (req) => remote.request(req),
      },
    }, new AbortController().signal);
    eq(closed, true);
    eq(remote.posts.some((p) => p.content.includes("未完了")), false);
    eq(q.outbox.pending("discord").some((op) => op.event === "aging"), false);
  },
);

scenario(
  "送信先の確認中に監視を三度停止しても、投稿前なら試行枠を失わない",
  async ({ q, remote, store }) => {
    q.receive(opened(issue));
    const discord = {
      store,
      reviewed: () => target,
      request: (req: Request) => remote.request(req),
    };
    for (let i = 0; i < 3; i++) {
      const stop = new AbortController();
      remote.duringChannel = () => stop.abort();
      await deliverServices(q, { discord }, stop.signal);
      eq(remote.posts.length, 0);
      eq(q.outbox.pending("discord")[0].tries, 0);
      eq(q.outbox.pending("discord")[0].uncertain, false);
    }
    remote.duringChannel = () => {};
    await deliverServices(q, { discord }, new AbortController().signal);
    eq(remote.posts.length, 1);
    eq(q.outbox.pending("discord").length, 0);
  },
);
for (const timing of ["before-post", "lost-response"]) {
  scenario(
    "再開提案の宛先確認と受領前後に人間が再開しても重複送信しない " + timing,
    async (s) => {
      const { q, remote } = s;
      q.receive(opened(issue));
      await q.outbox.drainAsync(s.adapter);
      eq(q.observeHumanState(issue, "closed", 1), true);
      await q.outbox.drainAsync(s.adapter);
      eq(q.proposeReopen(issue, q.revision(issue), "misclassification"), true);
      const deliver = () =>
        deliverServices(s.q, {
          discord: {
            store: s.store,
            reviewed: () => target,
            request: (req) => remote.request(req),
          },
        }, new AbortController().signal);
      const proposals = () =>
        remote.posts.filter((p) => p.content.includes("再開の判断"));
      if (timing === "before-post") {
        remote.duringChannel = () => {
          q.observeHumanState(issue, "open", 2);
        };
      } else remote.loseReply = true;
      await deliver();
      if (timing === "lost-response") {
        eq(proposals().length, 1);
        eq(proposals()[0].content.includes("misclassification"), false);
        eq(q.outbox.pending("discord")[0]?.uncertain, true);
        eq(q.observeHumanState(issue, "open", 2), true);
      }
      eq(q.get(issue)?.stage, "queued");
      s.restart();
      remote.duringChannel = () => {};
      remote.loseReply = false;
      await deliver();
      await deliver();
      eq(proposals().length, timing === "before-post" ? 0 : 1);
      eq(s.q.outbox.pending("discord").length, 0);
      eq(s.q.outbox.pending("github").length, 0);
    },
  );
}
scenario(
  "受付重複は滞留予約を作らず、送信確認中の受付重複でも通知を撤回",
  async ({ q, local, remote, adapter, store }) => {
    q.receive(opened(issue));
    q.receive(opened(issue + 1));
    const db = new DatabaseSync(local);
    try {
      const duplicate = db.prepare(
        "INSERT INTO history(issue,event,detail) VALUES(?,'backlog','')",
      );
      duplicate.run(issue + 1);
      await q.outbox.drainAsync(adapter);
      const now = new Date(Date.now() + 120000);
      eq(q.agingAlerts.scan(60, 20, 0, now).added, 1);
      let changed = false;
      remote.duringChannel = () => {
        if (!changed) {
          duplicate.run(issue);
          changed = true;
        }
      };
      await deliverServices(q, {
        discord: {
          store,
          reviewed: () => target,
          request: (req) => remote.request(req),
        },
      }, new AbortController().signal);
      eq(changed, true);
      eq(remote.posts.some((p) => p.content.includes("未完了")), false);
      eq(q.outbox.pending("discord").some((o) => o.event === "aging"), false);
    } finally {
      db.close();
    }
  },
);
scenario(
  "旧形式から再起動時に受付重複を照合し、未送信だけを止めて受領不明は照合する",
  async (s) => {
    s.q.receive(opened(issue));
    await s.q.outbox.drainAsync(s.adapter);
    const now = new Date(Date.now() + 120000);
    eq(s.q.agingAlerts.scan(60, 20, 0, now).added, 1);
    s.remote.loseReply = true;
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.q.outbox.pending("discord")[0].uncertain, true);
    eq(s.q.agingAlerts.scan(61, 20, 0, now).added, 1);
    const db = new DatabaseSync(s.local);
    try {
      db.exec("DROP TRIGGER retire_ambiguous_aging");
      db.prepare(
        "INSERT INTO history(issue,event,detail) VALUES(?,'opened','')",
      ).run(issue);
    } finally {
      db.close();
    }
    s.restart();
    const pending = s.q.outbox.pending("discord");
    eq(pending.length, 1);
    eq(pending[0].uncertain, true);
    await s.q.outbox.drainAsync(s.adapter);
    eq(s.remote.posts.filter((p) => p.content.includes("未完了")).length, 1);
    eq(s.q.outbox.pending("discord").length, 0);
  },
);
for (const repeat of [false, true]) {
  scenario(
    "失敗相談の応答消失と再起動後に元のスレッドで一度だけ照合 " +
      (repeat ? "同条件" : "上限"),
    async (s) => {
      const drain = () =>
        s.q.outbox.drainRoutes(() => s.adapter, false, "discord");
      s.q.receive(opened(issue));
      for (let n = 1; n <= 2; n++) {
        const job = s.q.claim()!;
        await drain();
        s.q.release(job, "private-checkpoint", {
          stage: "failed",
          reason: "private-note-" + (repeat ? 1 : n),
        });
        s.remote.loseReply = n === 2;
        await drain();
      }
      eq(s.q.outbox.pending("discord")[0]?.uncertain, true);
      const posts = s.remote.posts.map((p) => p.content);
      eq(posts.filter((p) => p.includes("再修正を待っています")).length, 1);
      eq(
        posts.filter((p) => p.includes(repeat ? "同じ条件" : "試行上限"))
          .length,
        1,
      );
      eq(posts.join("").includes("private-"), false);
      s.restart();
      s.remote.loseReply = false;
      s.remote.hideRecent = true;
      await drain();
      eq(s.q.outbox.pending("discord")[0]?.uncertain, true);
      s.remote.hideRecent = false;
      await drain();
      eq(s.q.outbox.pending("discord").length, 0);
      eq(s.remote.posts.length, posts.length);
      eq(s.q.get(issue)?.hold, repeat ? "unchanged" : "limit");
    },
    2,
  );
}
scenario(
  "管理画面で試行上限を解除した後も担当を再確認し、切り戻しと投稿応答消失を越えて一度だけ届ける",
  async (s) => {
    const { remote } = s;
    s.q.receive(opened(issue));
    const pass = () =>
      deliverServices(
        s.q,
        {
          discord: {
            store: s.store,
            reviewed: () => remote.destination,
            request: (req) => remote.request(req),
          },
        },
        new AbortController().signal,
        "discord",
      );
    remote.channel.thread_metadata.locked = true;
    for (let n = 0; n < 3; n++) await pass();
    eq(remote.posts.length, 0);
    const [item] = s.q.deliveryReviews.list();
    eq(item.state, "exhausted");
    const origin = "https://dashboard.invalid";
    const id = crypto.randomUUID();
    const approve = () =>
      dashboardApi({
        origin,
        queue: s.q,
        worker: "supervised",
        identify: () => ({
          id: "google/operator",
          grants: ["view", "decision"],
        }),
      })(
        new Request(origin + "/api", {
          method: "POST",
          headers: {
            origin,
            "Content-Type": "text/plain",
            "X-Steward-Revision": String(item.revision),
            "X-Steward-Command": id,
          },
          body: "/redeliver #" + issue + " " + item.source + " private-decided",
        }),
      );
    remote.channel.thread_metadata.locked = false;
    const calls = remote.calls.length;
    eq((await approve()).status, 200);
    eq(s.registry.switchOwner(issue, "steward", 1), true);
    s.restart();
    eq((await approve()).status, 200);
    await pass();
    eq(remote.calls.length, calls);
    eq(s.q.outbox.pending("discord")[0].tries, 0);
    eq(s.registry.switchOwner(issue, "legacy", 2), true);
    await pass();
    eq(remote.posts.length, 0);
    remote.destination = { ...target, generation: 3 };
    remote.loseReply = true;
    await pass();
    eq(remote.posts.length, 1);
    eq(remote.posts[0].content.includes("private-decided"), false);
    eq(s.q.deliveryReviews.list()[0].state, "uncertain");
    eq(s.q.deliveryReviews.list()[0].source, undefined);
    eq(s.registry.switchOwner(issue, "steward", 3), true);
    s.restart();
    remote.hideRecent = true;
    await pass();
    eq(s.q.outbox.pending("discord")[0].uncertain, true);
    eq((await approve()).status, 200);
    eq(s.q.outbox.pending("discord")[0].uncertain, true);
    remote.hideRecent = false;
    await pass();
    eq(s.q.outbox.pending("discord").length, 0);
    eq(remote.posts.length, 1);
  },
);
