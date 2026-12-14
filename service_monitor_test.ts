import { DiscordInbox } from "./discord_inbox.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import { Queue, REPO } from "./queue.ts";
import { monitorServices } from "./service_monitor.ts";
import { target, TrackingFixture } from "./testing/services.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import type { OpeningDecision } from "./github_openings.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + " got " + a);
}
const updatedAt = "2026-01-01T00:00:00Z";
const item = (number: number) => ({
  number,
  state: "open",
  updated_at: updatedAt,
  repository_url: "https://api.github.com/repos/" + REPO,
  assignees: [],
  user: { type: "User" },
});
Deno.test("一覧が無応答でも新着は審査後に配信。遅い監視先と例外から独立し、終了後の遅着を拒否", async () => {
  const q = new Queue(),
    ledger = new TrackingLedger(":memory:"),
    cloud = new TrackingFixture();
  const stop = new AbortController(), late = Promise.withResolvers<Response>();
  const watchdog = setTimeout(() => stop.abort(), 3000);
  let starts = 0, checks = 0, reports = 0;
  try {
    q.github.observe({
      issue: 88,
      updatedAt,
      assigned: false,
      state: "open",
      action: "opened",
      delivery: "first",
    });
    const current: OpeningDecision = {
      repo: REPO,
      issue: 88,
      assigned: false,
      state: "open",
      revision: 1,
      author: "User",
      updatedAt,
      authority: "fixture",
      record: 18,
      contentDigest: "sha256:" + "a".repeat(64),
      verdict: "normal",
    };
    await monitorServices(
      q,
      {
        backlog: {
          intervalMs: 1,
          config: {
            request: () => {
              starts++;
              return late.promise;
            },
          },
        },
        openings: {
          intervalMs: 2,
          config: {
            limit: 1,
            timeoutMs: 500,
            authority: "fixture",
            request: () => Promise.resolve(Response.json(item(88))),
            classify: () => {
              checks++;
              return Promise.resolve(current);
            },
          },
        },
        answers: {
          intervalMs: 1,
          config: {
            botId: 8,
            request: () => Promise.reject(Error("unexpected")),
            classify: () => null,
          },
        },
        delivery: {
          intervalMs: 2,
          config: {
            readOpening: () => Promise.resolve(current),
            tracking: { ...cloud.options(q), ledger, spaceKey: "DEMO" },
          },
        },
      },
      stop.signal,
      ({ service }) => {
        if (service === "answers") {
          reports++;
          return new Promise(() => {});
        }
        if (
          service === "delivery" && cloud.tasks.length === 1 &&
          cloud.pageIds.length === 1
        ) stop.abort();
        throw Error("unavailable");
      },
    );
    eq(cloud.tasks.length, 1);
    eq(cloud.pageIds.length, 1);
    eq(checks, 2);
    eq(starts, 1);
    eq(reports, 1);
    late.resolve(Response.json([item(2)]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    eq(q.github.get(2), undefined);
  } finally {
    clearTimeout(watchdog);
    q.close();
    ledger.close();
  }
});
Deno.test("起動前に全間隔を検証。緊急停止中は照会も行わず、復帰後に失敗したページだけを再試行", async () => {
  const q = new Queue(), stop = new AbortController(), pages: string[] = [];
  const timer = setTimeout(() => stop.abort(), 3000);
  const backlog = {
    intervalMs: 2,
    config: {
      request: (url: RequestInfo | URL) => {
        pages.push(String(url).split("page=").at(-1)!);
        if (pages.length === 1) return Promise.reject(Error("offline"));
        return Promise.resolve(Response.json(
          pages.length === 2
            ? Array.from({ length: 20 }, (_, i) => item(i + 1))
            : [item(21)],
        ));
      },
    },
  };
  try {
    const rejected = await monitorServices(
      q,
      {
        backlog,
        delivery: {
          config: {
            github: {
              botId: 2,
              request: () => Promise.reject(Error("unexpected")),
            },
          },
          intervalMs: 0,
        },
      },
      stop.signal,
      () => {},
    ).catch(() => true);
    eq(rejected, true);
    eq(pages.length, 0);
    q.requestMode("emergency");
    const states: string[] = [];
    await monitorServices(q, { backlog }, stop.signal, ({ state }) => {
      states.push(state);
      if (states.length === 1) q.requestMode("running");
      if (states.length === 4) stop.abort();
    });
    eq(states.join(), "waiting,unavailable,processed,processed");
    eq(pages.join(), "1,1,2");
    eq(q.github.list().length, 21);
  } finally {
    clearTimeout(timer);
    q.close();
  }
});
Deno.test("一覧の取得中に緊急停止と再開を挟んだ古い応答は分類待ちに追加しない", async () => {
  const q = new Queue(), stop = new AbortController();
  try {
    const states: string[] = [];
    await monitorServices(
      q,
      {
        backlog: {
          intervalMs: 1,
          config: {
            request: () => {
              q.requestMode("emergency");
              q.requestMode("running");
              return Promise.resolve(Response.json([item(53)]));
            },
          },
        },
      },
      stop.signal,
      ({ state }) => {
        states.push(state);
        stop.abort();
      },
    );
    eq(states.join(), "unavailable");
    eq(q.github.get(53), undefined);
  } finally {
    q.close();
  }
});
Deno.test("Jira が待機中でも調査ページが進み、復旧後は双方のリンクを一度だけ記録", async () => {
  const q = new Queue(),
    ledger = new TrackingLedger(":memory:"),
    cloud = new TrackingFixture();
  const stop = new AbortController(), gate = Promise.withResolvers<void>();
  let delayed = false, released = false;
  const observed = new Set<string>();
  const guard = setTimeout(() => {
    gate.resolve();
    stop.abort();
  }, 1400);
  try {
    q.receive({
      action: "opened",
      repository: { full_name: REPO },
      issue: { number: 88, state: "open" },
    });
    const config = {
      tracking: {
        ...cloud.options(q),
        ledger,
        spaceKey: "DEMO",
        send: async (r: Request) => {
          if (new URL(r.url).pathname.startsWith("/rest/") && !delayed) {
            delayed = true;
            await gate.promise;
          }
          return await cloud.http(r);
        },
      },
    };
    await monitorServices(
      q,
      { delivery: { intervalMs: 3, config } },
      stop.signal,
      ({ target }) => {
        if (target) observed.add(target);
        if (cloud.pageIds.length && delayed && !cloud.tasks.length) {
          released = true;
          gate.resolve();
        }
        if (
          released &&
          ledger.confirmed("confluence", 88)?.intent.peerId === "23" &&
          ledger.confirmed("jira", 88)?.intent.peerId === "25"
        ) stop.abort();
      },
    );
    eq(released, true);
    eq([...observed].sort().join(), "confluence,jira");
    eq(cloud.tasks.length, 1);
    eq(cloud.pageIds.length, 1);
    eq(ledger.confirmed("confluence", 88)?.intent.peerId, "23");
    eq(ledger.confirmed("jira", 88)?.intent.peerId, "25");
    eq(cloud.comments.length, 1);
  } finally {
    clearTimeout(guard);
    ledger.close();
    q.close();
  }
});

Deno.test("滞留の巡回はページを順に進め、監視再開後にも同じ通知を予約しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" }), q = new Queue(file);
  const db = new DatabaseSync(file);
  try {
    for (const id of [3, 2, 1]) q.receive(opened(id));
    db.exec(
      "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened'",
    );
    const pass = async () => {
      const stop = new AbortController(), states: string[] = [];
      const timer = setTimeout(() => stop.abort(), 2000);
      try {
        await monitorServices(
          q,
          {
            aging: {
              intervalMs: 1,
              config: { thresholdSeconds: 600, limit: 2 },
            },
          },
          stop.signal,
          ({ state }) => {
            states.push(state);
            if (states.length === 2) stop.abort();
          },
        );
        return states.join();
      } finally {
        clearTimeout(timer);
      }
    };
    eq(await pass(), "processed,processed");
    eq(await pass(), "idle,idle");
    eq(
      q.outbox.pending("discord").filter((op) => op.event === "aging").map(
        (op) => op.issue,
      ).join(),
      "1,2,3",
    );
  } finally {
    db.close();
    q.close();
    Deno.removeSync(file);
  }
});

Deno.test("配信キューが空でも実行途中の指示・未確定の投稿・引継ぎ中の返信を監視する", async () => {
  const q = new Queue(), db = new DatabaseSync(":memory:");
  const inbox = new DiscordInbox(db), store = inbox.delivery;
  const n = {
    messageId: "777",
    accountId: target.accountId,
    guildId: target.guildId,
    channelId: target.threadId,
    generation: 1,
  };
  const stop = new AbortController(), states: string[] = [];
  let calls = 0;
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    eq(store.threads.import(fixture.legacy, fixture.candidate).ok, true);
    eq(store.threads.switchOwner(target.issue, "legacy", 0), true);
    eq(inbox.claim(n, target.issue) && inbox.begin(n), true);
    const intent = {
      key: "Floorp/discord/900001/1",
      serial: 1,
      target,
      fingerprint: "a".repeat(64),
    };
    await monitorServices(
      q,
      {
        delivery: {
          intervalMs: 1,
          config: {
            discord: {
              store,
              reviewed: () => null,
              request: () => {
                calls++;
                throw Error("unexpected request");
              },
            },
          },
        },
      },
      stop.signal,
      ({ state }) => {
        states.push(state);
        switch (states.length) {
          case 1:
            inbox.finish(n, "accepted");
            break;
          case 2:
            store.begin(intent);
            store.uncertain(intent);
            break;
          case 3:
            store.confirm(intent, "discord/44/101");
            break;
          case 4: {
            const next = { ...n, messageId: "778" };
            inbox.claim(next, target.issue);
            inbox.begin(next);
            inbox.finish(next, "status", [], {
              issue: target.issue,
              payload: "{}",
            });
            break;
          }
          default:
            stop.abort();
        }
      },
    );
    eq(states.join(), "waiting,idle,waiting,idle,waiting");
    eq(calls, 0);
  } finally {
    clearTimeout(timer);
    db.close();
    q.close();
  }
});
