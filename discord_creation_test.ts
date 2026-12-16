import { floorpSite } from "./atlassian_route.ts";
import { prepareDiscordOwnership } from "./discord_ownership.ts";
import { DiscordInbox } from "./discord_inbox.ts";
import { monitorServices } from "./service_monitor.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import type { Creation, ThreadAuthority } from "./discord_creation.ts";
import { DatabaseSync } from "node:sqlite";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { Queue } from "./queue.ts";
import { deliverServices } from "./service_delivery.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { DiscordFixture, target, TrackingFixture } from "./testing/services.ts";
import {
  config,
  eq,
  issue,
  signal,
  signedDelivery,
  start,
  updatedAt,
} from "./testing/signed_case.ts";

Deno.test("受入01 新規スレッド作成直後の応答消失と再起動、再配達、切り戻しをまたいで一度だけ作成", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const open = () => {
    const q = new Queue(path),
      db = new DatabaseSync(path),
      store = new DiscordDeliveryStore(db);
    return {
      q,
      store,
      close() {
        db.close();
        q.close();
      },
    };
  };
  const inspect = async () => {
    const copy = { path, digest: snapshotDigest(path) };
    return await inspectDiscord(copy, copy);
  };
  let local = open();
  const deliver = await signedDelivery(), remote = new DiscordFixture();
  let saved: Creation | undefined, writes = 0, visible = false;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        visible && saved
          ? { ...saved, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      ),
    createOnce: (p) => {
      saved = p;
      writes++;
      throw Error("lost");
    },
  };
  const run = () =>
    local.store.creations.provision(local.q, issue, authority, signal);
  const pass = () =>
    deliverServices(
      local.q,
      {
        discord: {
          store: local.store,
          reviewed: () => local.store.creations.target(issue),
          request: (r) => remote.request(r),
        },
      },
      signal,
      "discord",
    );
  try {
    await start(local.q, deliver);
    eq(await run(), "uncertain");
    eq(local.store.waiting(), true);
    eq(local.store.threads.import(data.legacy, data.candidate).ok, false);
    await pass();
    eq(remote.calls.length, 0);
    local.close();
    eq((await inspect())?.creations.pending, 1);
    local = open();
    eq((await deliver(local.q, "fresh-delivery")).status, 204);
    eq(await run(), "uncertain");
    eq(writes, 1);
    visible = true;
    eq(await run(), "ready");
    eq(local.store.waiting(), false);
    eq(local.store.creations.target(issue)?.threadId, target.threadId);
    await pass();
    await pass();
    eq(remote.posts.length, 2);
    eq(local.store.threads.switchOwner(issue, "steward", 1), true);
    eq(await run(), "held");
    eq(local.store.creations.target(issue), null);
    eq(local.store.threads.switchOwner(issue, "legacy", 2), true);
    eq(local.store.creations.target(issue)?.generation, 3);
    local.close();
    eq((await inspect())?.creations.confirmed, 1);
    local = open();
    eq(await run(), "ready");
    await pass();
    eq(remote.posts.length, 2);
    eq(writes, 1);
  } finally {
    local.close();
    Deno.removeSync(path);
  }
});
Deno.test("登録済みスレッドの本体が欠落しても新規作成や別名への付け替えを許可しない", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  try {
    await start(q);
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    db.exec(
      "DELETE FROM inherited WHERE issue=900001; DELETE FROM handoffs WHERE issue=900001; DELETE FROM legacy WHERE issue=900001",
    );
    let calls = 0;
    for (const thread of ["thread-1", "thread-3"]) {
      const result = await store.creations.provision(q, issue, {
        guarantee: "exclusive-conditional-create",
        timeoutMs: 1000,
        approved: () => ({
          ...target,
          thread,
          version: updatedAt,
          intakeRevision: 1,
        }),
        inspect: (p) => {
          calls++;
          return Promise.resolve({ ...p, state: "available" });
        },
        createOnce: () => {
          calls++;
          return Promise.resolve();
        },
      }, signal);
      eq(result, "held");
    }
    eq(calls, 0);
    eq(store.creations.pending(), false);
  } finally {
    db.close();
    q.close();
  }
});

Deno.test("新規スレッドは未確定の間は読み取りだけを許し、失効と未作成の確証を得た後だけ次の試行に進む", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  const attempts: Creation[] = [];
  let proof: "available" | "created" | "fenced" = "available";
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        proof === "created"
          ? { ...p, state: "created", threadId: target.threadId }
          : { ...p, state: proof },
      ),
    createOnce: (p) => {
      attempts.push(p);
      if (attempts.length === 2) proof = "created";
      return Promise.resolve();
    },
  };
  const run = () => store.creations.provision(q, issue, authority, signal);
  try {
    eq(await run(), "held");
    await start(q);
    eq(await run(), "uncertain");
    eq(await run(), "uncertain");
    eq(attempts.length, 1);
    proof = "fenced";
    eq(await run(), "fenced");
    eq(attempts.length, 1);
    proof = "available";
    eq(await run(), "ready");
    eq(attempts.length, 2);
    eq(attempts[0].key, attempts[1].key);
    eq(attempts[0].attempt !== attempts[1].attempt, true);
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("新規スレッドの予約は競合する2接続で共有し、旧受領・別Bot・別宛先・同一ID・停止後の応答を採用しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(), a = new DatabaseSync(path), b = new DatabaseSync(path);
  const first = new DiscordDeliveryStore(a),
    second = new DiscordDeliveryStore(b);
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 2000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) => Promise.resolve({ ...p, state: "available" }),
    createOnce: (p) => {
      calls++;
      eq(Object.isFrozen(p), true);
      return gate.promise;
    },
  };
  const run = (store = second) =>
    store.creations.provision(q, issue, authority, signal);
  try {
    await start(q);
    const pending = run(first);
    eq(await run(), "held");
    eq(calls, 1);
    eq(second.waiting(), true);
    eq(second.threads.import(data.legacy, data.candidate).ok, false);
    gate.resolve();
    eq(await pending, "uncertain");
    for (
      const patch of [
        { accountId: "2" },
        { guildId: "9" },
        { channelId: "8" },
        { threadId: target.channelId },
        { threadId: "18446744073709551616" },
        { attempt: "previous" },
        { intakeRevision: 2 },
        { key: "other" },
        { version: "other" },
        { thread: "thread-2" },
      ]
    ) {
      authority.inspect = (p) =>
        Promise.resolve({
          ...p,
          state: "created",
          threadId: target.threadId,
          ...patch,
        });
      eq(await run(), "uncertain");
      eq(first.creations.target(issue), null);
    }
    authority.inspect = (p) => {
      q.requestMode("emergency");
      return Promise.resolve({
        ...p,
        state: "created",
        threadId: target.threadId,
      });
    };
    eq(await run(), "uncertain");
    eq(await run(), "held");
    eq(first.waiting(), true);
    eq(calls, 1);
  } finally {
    gate.resolve();
    q.close();
    a.close();
    b.close();
    Deno.removeSync(path);
  }
});
Deno.test("受入01 常駐監視で新規案件を受け付け、作成中断と再起動後の再通知でも Jira・調査ページ・新規スレッド各1件", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const deliver = await signedDelivery();
  const cloud = new TrackingFixture(issue, floorpSite),
    remote = new DiscordFixture();
  let created: Creation | undefined, writes = 0;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1500,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) =>
      Promise.resolve(
        created
          ? { ...created, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      ),
    createOnce: (p) => {
      writes++;
      created = p;
      throw Error("Lost receipt");
    },
  };
  async function cycle(first: boolean) {
    const q = new Queue(path),
      db = new DatabaseSync(path),
      store = new DiscordDeliveryStore(db),
      ledger = new TrackingLedger(path);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 5000);
    try {
      if (first) await start(q, deliver);
      else eq((await deliver(q, "retry-01")).status, 204);
      const services = config(q, ledger, store, cloud, remote, new Map());
      services.discord!.reviewed = () => store.creations.target(issue);
      let done = false;
      await monitorServices(
        q,
        {
          discordThreads: { config: authority, intervalMs: 10 },
          delivery: { intervalMs: 10, config: services },
        },
        stop.signal,
        ({ service, state }) => {
          if (
            first
              ? service === "discordThreads" && state === "unconfirmed"
              : cloud.tasks.length > 0 && cloud.pageIds.length > 0 &&
                remote.posts.length >= 2 && !q.outbox.pending("discord").length
          ) {
            done = true;
            stop.abort();
          }
        },
      );
      eq(done, true);
      eq(q.list().length, 1);
      eq(writes, 1);
      if (first) {
        eq(q.progress.read("discordThreads")?.position, issue);
        eq(remote.calls.length, 0);
      } else {
        await deliverServices(q, services, signal);
        eq(cloud.tasks.length, 1);
        eq(cloud.pageIds.length, 1);
        eq(remote.posts.length, 2);
        eq(store.creations.target(issue)?.threadId, target.threadId);
        eq(store.threads.get(issue)?.owner, "steward");
      }
    } finally {
      clearTimeout(timer);
      ledger.close();
      db.close();
      q.close();
    }
  }
  try {
    await cycle(true);
    await cycle(false);
  } finally {
    Deno.removeSync(path);
  }
});
Deno.test("新規スレッド作成中に緊急停止したら追加照会せず監視に未確認を残す", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  let reads = 0, writes = 0;
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 1000,
    approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
    inspect: (p) => {
      reads++;
      return Promise.resolve({ ...p, state: "available" });
    },
    createOnce: () => {
      writes++;
      q.requestMode("emergency");
      return Promise.resolve();
    },
  };
  try {
    await start(q);
    eq(
      await store.creations.provision(q, issue, authority, signal),
      "uncertain",
    );
    eq(reads, 1);
    eq(writes, 1);
    for (const enabled of [false, true]) {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 2000);
      try {
        await monitorServices(
          q,
          {
            discordThreads: enabled
              ? { config: authority, intervalMs: 200 }
              : undefined,
            delivery: {
              intervalMs: 200,
              config: {
                discord: {
                  store,
                  reviewed: () => null,
                  request: () => {
                    writes++;
                    throw Error("Unexpected post");
                  },
                },
              },
            },
          },
          stop.signal,
          ({ service }) => {
            if (service === "delivery") stop.abort();
          },
        );
        const row = q.observations.report()?.find((r) =>
          r.key === "discordThreads"
        );
        eq(row && "result" in row ? row.result : null, "unconfirmed");
        eq(reads, 1);
        eq(writes, 1);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("新規スレッドの照合は同秒の編集でも再承認が必要。期限後に届いた作成結果は旧宛先を維持して再取得", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  let reads = 0, writes = 0, revision = 1, channelId = target.channelId;
  let saved: Creation | undefined;
  const delay = Promise.withResolvers<void>();
  const authority: ThreadAuthority = {
    guarantee: "exclusive-conditional-create",
    timeoutMs: 100,
    approved: () => ({
      ...target,
      version: updatedAt,
      intakeRevision: revision,
      channelId,
    }),
    inspect: (p) => {
      reads++;
      return Promise.resolve(
        saved
          ? { ...saved, state: "created", threadId: target.threadId }
          : { ...p, state: "available" },
      );
    },
    createOnce: async (p) => {
      writes++;
      await delay.promise;
      saved = p;
    },
  };
  const run = () => store.creations.provision(q, issue, authority, signal);
  const current = {
    issue,
    updatedAt,
    state: "open" as const,
    assigned: false,
    author: "User" as const,
  };
  try {
    eq((await (await signedDelivery())(q)).status, 202);
    eq(q.github.confirm(issue, 1, "normal", current), "queued");
    eq(await run(), "uncertain");
    delay.resolve();
    await delay.promise;
    eq(store.creations.target(issue), null);
    eq(
      q.github.observe({
        ...current,
        action: "edited",
        delivery: "same-second",
      }),
      true,
    );
    eq(q.github.get(issue)?.revision, 2);
    await run();
    eq(reads, 1);
    q.github.confirm(issue, 2, "normal", current);
    eq(q.github.approvedVersion(issue), updatedAt);
    await run();
    eq(reads, 1);
    revision = 2;
    channelId = "98";
    eq(await run(), "held");
    eq(reads, 1);
    channelId = target.channelId;
    eq(await run(), "ready");
    eq(reads, 2);
    eq(writes, 1);
  } finally {
    delay.resolve();
    q.close();
    db.close();
  }
});
Deno.test("スレッド作成予約より古い受付のコピー、宛先や試行の不一致は復旧を保留する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const queue = Deno.makeTempFileSync({ dir: ".test" });
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = () => inspectDiscord(copy(queue), copy(path));
  const update = (path: string, sql: string) => {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  try {
    const q = new Queue(queue), db = new DatabaseSync(path);
    try {
      await start(q);
      const store = new DiscordDeliveryStore(db);
      let created = false;
      const authority: ThreadAuthority = {
        guarantee: "exclusive-conditional-create",
        timeoutMs: 1000,
        approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
        inspect: (p) =>
          Promise.resolve(
            created
              ? { ...p, state: "created", threadId: target.threadId }
              : { ...p, state: "available" },
          ),
        createOnce: () => {
          created = true;
          return Promise.resolve();
        },
      };
      eq(await store.creations.provision(q, issue, authority, signal), "ready");
    } finally {
      q.close();
      db.close();
    }
    eq((await inspect())?.creations.confirmed, 1);
    const manifest = path + ".json";
    try {
      const legacy = { ...data.legacy, threads: data.legacy.threads.slice(1) };
      Deno.writeTextFileSync(manifest, JSON.stringify(legacy));
      const db = new DatabaseSync(path);
      try {
        const threads = new DiscordDeliveryStore(db).threads;
        eq(threads.importInventory(legacy, legacy).ok, false);
        eq(threads.get(legacy.threads[0].issue), null);
        eq(
          new DiscordDeliveryStore(db).threads.import(legacy, legacy).ok,
          true,
        );
      } finally {
        db.close();
      }
      eq(
        (await inspectDiscord(copy(queue), copy(path), copy(manifest)))
          ?.verifiedLegacyThreads,
        1,
      );
      // Only the inherited issue may move. A newly provisioned thread has
      // its own recorded creation and must keep its original generation.
      const connection = new DatabaseSync(path);
      try {
        new DiscordInbox(connection);
      } finally {
        connection.close();
      }
      const point = await inspectDiscord(
        copy(queue),
        copy(path),
        copy(manifest),
      );
      if (!point?.checkpoint) throw Error("Missing mixed checkpoint");
      const plan = await prepareDiscordOwnership(
        copy(queue),
        copy(path),
        ".test",
        copy(manifest),
        point.checkpoint,
        "legacy",
      );
      if (!plan) throw Error("Missing mixed ownership candidate");
      const candidate = ".test/" + plan.file;
      try {
        eq(plan.transferred, 1);
        const after = await inspectDiscord(
          copy(queue),
          copy(candidate),
          copy(manifest),
          plan.checkpoint,
        );
        eq(after?.creations.confirmed, 1);
        eq(after?.steward, point.steward + 1);
      } finally {
        Deno.removeSync(candidate);
      }
      Deno.writeTextFileSync(manifest, JSON.stringify(data.legacy));
      eq(await inspectDiscord(copy(queue), copy(path), copy(manifest)), null);
    } finally {
      Deno.removeSync(manifest);
    }
    update(queue, "UPDATE github_intake SET revision=0");
    eq(await inspect(), null);
    update(
      queue,
      "UPDATE github_intake SET revision=1,updatedAt='2026-12-10T11:59:59Z'",
    );
    eq(await inspect(), null);
    update(queue, "UPDATE github_intake SET updatedAt='2026-12-10T12:00:00Z'");
    eq((await inspect())?.creations.confirmed, 1);
    update(path, "UPDATE discord_routes SET thread='88'");
    eq(await inspect(), null);
    update(
      path,
      "UPDATE discord_routes SET thread='44'; UPDATE discord_creations SET attempt='stale'",
    );
    eq(await inspect(), null);
  } finally {
    Deno.removeSync(path);
    Deno.removeSync(queue);
  }
});

Deno.test("新規スレッドの未確認予約は元の実行先だけに照会し、切替先の未作成証明では解放しない", async () => {
  const q = new Queue(),
    db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db);
  try {
    await start(q, await signedDelivery());
    let origin: string | undefined = "https://first.invalid",
      reads = 0,
      writes = 0;
    const run = () =>
      store.creations.provision(q, issue, {
        guarantee: "exclusive-conditional-create",
        timeoutMs: 1000,
        get authority() {
          return origin;
        },
        approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
        inspect: (p) => {
          reads++;
          return Promise.resolve({
            ...p,
            state: writes ? "fenced" : "available",
          });
        },
        createOnce() {
          writes++;
          throw Error("lost");
        },
      }, signal);
    eq(await run(), "uncertain");
    eq(reads, 1);
    for (origin of ["https://second.invalid", undefined]) {
      eq(await run(), "held");
      eq(store.creations.pending(), true);
      eq(reads, 1);
    }
    origin = "https://first.invalid";
    eq(await run(), "fenced");
    eq(reads, 2);
    eq(writes, 1);
  } finally {
    db.close();
    q.close();
  }
});

for (const state of ["created", "fenced"] as const) {
  for (const change of ["stop", "attempt", "alias"] as const) {
    Deno.test(
      "作成照合後の書込待ち中に変化した予約を保持 " + state + "/" + change,
      async () => {
        const q = new Queue(), db = new DatabaseSync(":memory:");
        try {
          await start(q);
          const registry = new DiscordDeliveryStore(db).creations;
          let calls = 0, changed = false;
          const authority: ThreadAuthority = {
            guarantee: "exclusive-conditional-create",
            timeoutMs: 1500,
            approved: () => ({
              ...target,
              version: updatedAt,
              intakeRevision: 1,
            }),
            createOnce: () => {
              calls++;
              throw Error("lost");
            },
            inspect: (p) => {
              if (!calls) return Promise.resolve({ ...p, state: "available" });
              const changeRow = () => {
                changed = true;
                if (change === "stop") q.requestMode("emergency");
                else {db.prepare(
                    "UPDATE discord_creations SET " + change + "=?",
                  ).run(crypto.randomUUID());}
              };
              if (change === "stop") {
                const exec = db.exec.bind(db);
                db.exec = (sql) => {
                  if (sql === "BEGIN IMMEDIATE" && !changed) changeRow();
                  return exec(sql);
                };
              } else changeRow();
              return Promise.resolve(
                state === "created"
                  ? { ...p, state, threadId: target.threadId }
                  : { ...p, state },
              );
            },
          };
          const run = () => registry.provision(q, issue, authority, signal);
          eq(await run(), "uncertain");
          const result = await run();
          eq(changed, true);
          eq(result === "ready" || result === "fenced", false);
          eq(registry.pending(), true);
          eq(
            db.prepare("SELECT COUNT(*) AS n FROM discord_routes").get()?.n,
            0,
          );
          eq(calls, 1);
        } finally {
          db.close();
          q.close();
        }
      },
    );
  }
}

Deno.test("作成予約の書込待ち中に緊急停止されたら未送信の予約を残さない", async () => {
  const q = new Queue(), db = new DatabaseSync(":memory:");
  try {
    await start(q);
    const registry = new DiscordDeliveryStore(db).creations;
    const exec = db.exec.bind(db);
    let stopped = false, writes = 0;
    db.exec = (sql) => {
      if (sql === "BEGIN IMMEDIATE") {
        q.requestMode("emergency");
        stopped = true;
      }
      return exec(sql);
    };
    eq(
      await registry.provision(q, issue, {
        guarantee: "exclusive-conditional-create",
        timeoutMs: 1500,
        approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
        inspect: (p) => Promise.resolve({ ...p, state: "available" }),
        createOnce: () => {
          writes++;
          return Promise.resolve();
        },
      }, signal),
      "held",
    );
    eq(stopped, true);
    eq(writes, 0);
    eq(registry.pending(), false);
  } finally {
    db.close();
    q.close();
  }
});
