import { ServiceObservations } from "./service_observations.ts";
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

async function once(q: Queue, schedule: Parameters<typeof monitorServices>[1]) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3000);
  let state = "";
  try {
    await monitorServices(q, schedule, stop.signal, (s) => {
      state = s.state;
      stop.abort();
    });
    if (!state) throw Error("No service report");
    return state;
  } finally {
    clearTimeout(timer);
  }
}
Deno.test("一覧で既存案件の担当が見つかった巡回だけを処理ありとし、重複と保留中の通知を維持", async () => {
  const q = new Queue();
  try {
    for (const issue of [1, 2]) {
      const state = {
        issue,
        updatedAt,
        state: "open",
        assigned: false,
        author: "User",
      } as const;
      q.github.observe({
        ...state,
        action: "opened",
        delivery: "fresh-" + issue,
      });
      eq(q.github.confirm(issue, 1, "normal", state), "queued");
    }
    q.github.observe({
      issue: 2,
      state: "open",
      assigned: false,
      updatedAt,
      action: "edited",
      delivery: "edit",
    });
    const schedule = {
      backlog: {
        intervalMs: 1000,
        config: {
          request: () =>
            Promise.resolve(
              Response.json(
                [1, 2].map((id) => ({ ...item(id), assignees: [{ id: 8 }] })),
              ),
            ),
        },
      },
    };
    eq(await once(q, schedule), "processed");
    eq(q.github.get(1)?.action, "preflight");
    eq(q.github.get(2)?.action, "edited");
    eq(await once(q, schedule), "idle");
    eq(q.github.get(1)?.revision, 2);
    eq(q.github.get(2)?.revision, 2);
  } finally {
    q.close();
  }
});
Deno.test("増え続ける外部一覧で前ページへ移動した案件を再起動後に拾い、後半も取り込む", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const pages: number[] = [];
  const schedule: Parameters<typeof monitorServices>[1] = {
    backlog: {
      intervalMs: 300,
      config: {
        request: (input) => {
          const page = Number(new URL(String(input)).searchParams.get("page"));
          pages.push(page);
          // After page 1 was read, the oldest issue closes. #21 moves to page 1.
          const start = (page - 1) * 20 + (pages.length === 1 ? 1 : 2);
          return Promise.resolve(
            Response.json(
              Array.from({ length: 20 }, (_, i) => item(start + i)),
            ),
          );
        },
      },
    },
  };
  try {
    for (let step = 0; step < 11; step++) {
      const q = new Queue(path);
      try {
        await once(q, schedule);
        if (step === 1) eq(q.github.get(21), undefined);
        if (step === 10) {
          eq(q.github.get(21)?.revision, 1);
          eq(q.github.get(181)?.revision, 1);
          eq(q.github.get(2)?.revision, 1);
          eq(q.outbox.pending().length, 0);
        }
      } finally {
        q.close();
      }
    }
    eq(pages.join(), "1,2,3,4,1,5,6,7,8,2,9");
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("外部審査台帳の再確認と通常取得は片方の失敗で互いの位置を失わない", async () => {
  const q = new Queue(), positions: number[] = [];
  const schedule: Parameters<typeof monitorServices>[1] = {
    reassessments: {
      intervalMs: 300,
      config: {
        botId: 3,
        reviewed: () => null,
        request: () => Promise.reject(Error("unexpected")),
        latest: () => Promise.resolve(null),
        next: (after) => {
          positions.push(after);
          if (positions.length === 5 || positions.length === 7) {
            return Promise.reject(Error("offline"));
          }
          return Promise.resolve({ issue: 100, record: after + 17 });
        },
      },
    },
  };
  try {
    for (let i = 1; i <= 15; i++) {
      eq(
        await once(q, schedule),
        i === 5 || i === 7 ? "unavailable" : "waiting",
      );
    }
    eq(positions.join(), "0,17,34,51,0,68,85,85,102,0,119,136,153,170,17");
    eq(q.progress.read("reassessments")?.position, 187);
  } finally {
    q.close();
  }
});

Deno.test("再確認中に過去の審査記録がなくなっても範囲外の案件は通常取得に残す", async () => {
  const q = new Queue();
  let reads = 0;
  const schedule: Parameters<typeof monitorServices>[1] = {
    reassessments: {
      intervalMs: 300,
      config: {
        botId: 3,
        reviewed: () => null,
        request: () => Promise.reject(Error("unexpected")),
        latest: () => Promise.resolve(null),
        next: (after) => {
          reads++;
          if (reads === 5) eq(after, 0);
          if (reads === 6) eq(after, 40);
          return Promise.resolve({
            issue: 100,
            record: reads >= 5 ? 90 : after + 10,
          });
        },
      },
    },
  };
  try {
    for (let i = 0; i < 4; i++) eq(await once(q, schedule), "waiting");
    eq(await once(q, schedule), "idle");
    eq(q.progress.read("reassessments")?.position, 40);
    eq(await once(q, schedule), "waiting");
    eq(q.progress.read("reassessments")?.position, 90);
    eq(reads, 6);
  } finally {
    q.close();
  }
});

Deno.test("外部一覧の再確認は終点を延長せず、停止後の失敗と旧接続の成功は位置に反映しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new Queue(path);
  try {
    const page = () => q.progress.page("backlog")!;
    const forward = () => {
      for (let i = 0; i < 4; i++) {
        const current = page();
        eq(current.visit, current.position);
        eq(q.progress.advance(current, current.visit + 1), true);
      }
    };
    forward();
    const stale = page();
    eq(stale.visit, 1);
    peer.requestMode("emergency");
    peer.requestMode("running");
    q.progress.failed(stale);
    eq(page().visit, 1);
    eq(peer.progress.advance(peer.progress.page("backlog")!, 2), true);
    eq(q.progress.advance(stale, 2), false);
    for (const n of [2, 3, 4]) {
      forward();
      const recheck = page();
      eq(recheck.visit, n);
      eq(recheck.revisit?.until, 5);
      eq(q.progress.advance(recheck, n + 1), true);
    }
    eq(page().position, 17);
    forward();
    eq(page().visit, 1);
    eq(page().revisit?.until, 21);
    eq(q.progress.advance(page(), null), true);
    eq(page().visit, 21);
    eq(q.progress.advance(page(), null), true);
    eq(page().visit, 1);
    eq(page().revisit, null);
  } finally {
    q.close();
    peer.close();
    Deno.removeSync(path);
  }
});

Deno.test("毎回再起動しても一覧は失敗したページから再試行し滞留の後半まで走査する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const pages: number[] = [];
  let q = new Queue(path);
  const restart = () => {
    q.close();
    q = new Queue(path);
  };
  try {
    for (const id of [103, 102, 101]) q.receive(opened(id));
    const db = new DatabaseSync(path);
    db.exec(
      "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened'",
    );
    db.close();
    const backlog = {
      intervalMs: 500,
      config: {
        request: (url: RequestInfo | URL) => {
          const page = Number(new URL(String(url)).searchParams.get("page"));
          pages.push(page);
          if (pages.length === 2) return Promise.reject(Error("offline"));
          return Promise.resolve(Response.json(
            page === 1
              ? Array.from({ length: 20 }, (_, i) => item(i + 1))
              : [item(21)],
          ));
        },
      },
    };
    for (const state of ["processed", "unavailable", "processed", "idle"]) {
      eq(await once(q, { backlog }), state);
      restart();
      await once(q, {
        aging: { intervalMs: 500, config: { limit: 1, thresholdSeconds: 2 } },
      });
      restart();
    }
    eq(pages.join(), "1,2,2,1");
    eq(q.github.list().length, 21);
    eq(
      q.outbox.pending("discord").filter((o) => o.event === "aging").map((o) =>
        o.issue
      ).join(),
      "101,102,103",
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("新着が途切れず毎回再起動しても滞留の再確認と後続案件の両方が進む", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const aging = {
    intervalMs: 500,
    config: { limit: 1, thresholdSeconds: 86400 },
  };
  const expire = (issue: number) => {
    const db = new DatabaseSync(path);
    try {
      eq(
        db.prepare(
          "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened' AND issue=?",
        ).run(issue).changes,
        1,
      );
    } finally {
      db.close();
    }
  };
  try {
    for (let id = 102; id <= 110; id++) {
      const q = new Queue(path);
      try {
        if (id === 102) eq(q.receive(opened(101)), true);
        eq(q.receive(opened(id)), true);
        if (id === 103) expire(101);
        if (id === 104) expire(104);
        await once(q, { aging });
        const notifications = q.outbox.pending("discord").filter((o) =>
          o.event === "aging"
        ).map((o) => o.issue);
        if (id === 104) eq(notifications.join(), "101");
        if (id === 110) eq(notifications.join(), "101,104");
      } finally {
        q.close();
      }
    }
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("先頭の新着照会が失敗しても追加受付の途中で再確認し、分類済み案件を再登録しない", async () => {
  const q = new Queue();
  const visited: number[] = [];
  const add = (issue: number) =>
    q.github.observe({
      issue,
      updatedAt,
      assigned: false,
      state: "open",
      action: "opened",
      delivery: "notice-" + issue,
    });
  const schedule: Parameters<typeof monitorServices>[1] = {
    openings: {
      intervalMs: 300,
      config: {
        timeoutMs: 1000,
        limit: 1,
        authority: "fixture",
        request: (input) => {
          const issue = Number(
            new URL(input instanceof Request ? input.url : String(input))
              .pathname.split("/").at(-1),
          );
          visited.push(issue);
          if (visited.length === 1) return Promise.reject(Error("offline"));
          return Promise.resolve(Response.json(item(issue)));
        },
        classify: (s) =>
          Promise.resolve({
            ...s,
            verdict: "normal",
            authority: "fixture",
            record: s.issue,
            contentDigest: "sha256:" + "a".repeat(64),
          }),
      },
    },
  };
  try {
    add(80);
    add(81);
    eq(await once(q, schedule), "waiting");
    for (const id of [82, 83, 84, 85]) {
      add(id);
      eq(await once(q, schedule), "processed");
    }
    eq(visited.indexOf(80, 1) > 0, true);
    eq(q.get(80)?.stage, "queued");
    eq(q.get(83)?.stage, "queued");
    eq(
      q.outbox.pending("discord").filter((o) =>
        o.issue === 80 && o.event === "opened"
      ).length,
      1,
    );
  } finally {
    q.close();
  }
});

Deno.test("案件・新着通知・回答はそれぞれの台帳の終点を使い、先頭に戻った後の古い更新を拒む", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    peer = new Queue(path),
    db = new DatabaseSync(path);
  const seed = (id: number) => {
    eq(q.receive(opened(id)), true);
    q.github.observe({
      issue: 1000 + id,
      updatedAt,
      assigned: false,
      state: "open",
      action: "opened",
      delivery: "notice-" + id,
    });
    db.prepare("INSERT INTO github_answers VALUES(?,?,1,1,?,?,?,1,1,0)").run(
      2000 + id,
      id,
      updatedAt,
      updatedAt,
      updatedAt,
    );
  };
  try {
    seed(1);
    seed(2);
    const groups = [
      ["aging", 0],
      ["ranking", 0],
      ["formal", 0],
      ["discordThreads", 0],
      ["openings", 1000],
      ["transitions", 1000],
      ["answers", 2000],
    ] as const;
    for (const [name, offset] of groups) {
      eq(q.progress.advance(q.progress.page(name)!, offset + 1), true);
      eq(q.progress.read(name)?.through, offset + 2);
    }
    seed(3);
    for (const [name, offset] of groups) {
      const from = q.progress.page(name)!;
      eq(from.position, offset + 1);
      eq(q.progress.advance(from, offset + 2), true);
      const stale = q.progress.read(name)!;
      eq(stale.through, offset + 2);
      const next = peer.progress.page(name)!;
      eq(next.position, 0);
      eq(q.progress.advance(stale, offset + 3), false);
      eq(peer.progress.advance(next, offset + 1), true);
      eq(q.progress.read(name)?.through, offset + 3);
    }
  } finally {
    db.close();
    q.close();
    peer.close();
    Deno.removeSync(path);
  }
});

Deno.test("巡回の折返しと緊急停止を挟むと同じページ番号でも旧接続の再開位置は保存しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new Queue(path);
  try {
    for (
      const service of [
        "aging",
        "ranking",
        "backlog",
        "formal",
        "openings",
        "answers",
        "transitions",
        "reassessments",
        "discordThreads",
      ] as const
    ) {
      const original = q.progress.read(service)!;
      eq(
        peer.progress.advance(
          peer.progress.read(service)!,
          original.position + 1,
        ),
        true,
      );
      eq(peer.progress.advance(peer.progress.read(service)!, null), true);
      eq(q.progress.advance(original, original.position + 1), false);
      const second = q.progress.read(service)!;
      peer.requestMode("emergency");
      eq(q.progress.read(service), null);
      peer.requestMode("running");
      eq(q.progress.advance(second, second.position + 1), false);
      eq(q.progress.read(service)?.position, original.position);
    }
  } finally {
    q.close();
    peer.close();
    Deno.removeSync(path);
  }
});

function observed(row: import("./ui/monitor_types.ts").MonitorRow) {
  if (!("started" in row)) throw Error("Missing service observation");
  return row;
}
Deno.test("監視記録は別接続の遅い完了・停止で上書きせず、再起動後も前回の結果と今回の開始を区別", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const peer = new Queue(path);
  const current = (at: number) =>
    q.observations.report(at)!.find((r) => r.key === "jira")!;
  try {
    eq(current(10).phase, "unobserved");
    const old = peer.observations.begin("jira", 100, 20);
    const second = q.observations.begin("jira", 100, 20);
    eq(peer.observations.finish(old, "processed", 30), false);
    eq(q.observations.finish(second, "waiting", 40), true);
    eq(peer.observations.stop(old, 50), false);
    eq(current(30).phase, "unknown");
    eq(current(140).phase, "scheduled");
    eq(current(141).phase, "overdue");
    const last = q.observations.begin("jira", 100, 180);
    q.close();
    q = new Queue(path);
    const row = observed(current(500));
    eq(row.phase, "unfinished");
    eq(row.lastAt, 40);
    eq(row.result, "waiting");
    eq(row.started, 180);
    eq(current(300180).phase, "unfinished");
    eq(current(300181).phase, "prolonged");
    eq(observed(current(300181)).result, "waiting");
    eq(JSON.stringify(row).includes(last.id), false);
    eq(q.observations.stop(last, 510), true);
    eq(current(600).phase, "stopped");
    eq(peer.observations.finish(last, "idle", 610), false);
    eq(observed(current(620)).result, "waiting");
  } finally {
    q.close();
    peer.close();
    Deno.removeSync(path);
  }
});
Deno.test("長い巡回周期の終了未確認は3周期を超えてから警告し、遅れた完了で復帰する", () => {
  const q = new Queue();
  try {
    const cycle = q.observations.begin("formal", 600000, 10);
    const phase = (now: number) =>
      q.observations.report(now)?.find((r) => r.key === "formal")?.phase;
    eq(phase(1800010), "unfinished");
    eq(phase(1800011), "prolonged");
    eq(q.observations.finish(cycle, "idle", 1800050), true);
    eq(phase(1800051), "scheduled");
  } finally {
    q.close();
  }
});
Deno.test("巡回例外や一時停止を記録するが記録先の障害でも受信と次の巡回は維持", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(file), db = new DatabaseSync(file);
  try {
    const state = () =>
      q.observations.report()!.find((s) => s.key === "backlog")!;
    let reads = 0;
    const schedule = {
      backlog: {
        intervalMs: 150,
        config: {
          request: () => {
            if (++reads === 1) return Promise.reject(Error("private failure"));
            return Promise.resolve(Response.json([item(99)]));
          },
        },
      },
    };
    eq(await once(q, schedule), "unavailable");
    eq(observed(state()).result, "unavailable");
    eq(state().phase, "stopped");
    eq(JSON.stringify(state()).includes("private"), false);
    q.requestMode("paused");
    eq(await once(q, schedule), "waiting");
    eq(observed(state()).result, "suspended");
    eq(reads, 1);
    q.requestMode("running");
    db.exec("DROP TABLE service_observations");
    eq(await once(q, schedule), "processed");
    eq(q.github.get(99)?.revision, 1);
    eq(q.observations.report(), null);
    eq(await once(q, schedule), "idle");
    eq(reads, 3);
  } finally {
    db.close();
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("監視記録は他接続の書込終了を待たず、同じ接続の通常更新には元の待機時間を維持", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const db = new DatabaseSync(path), peer = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const records = new ServiceObservations(db);
    const loop = records.watch("discord", 500);
    const timeout = () => db.prepare("PRAGMA busy_timeout").get()?.timeout;
    peer.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    loop.start()("idle");
    eq(performance.now() - started < 1000, true);
    eq(timeout(), 3000);
    peer.exec("ROLLBACK");
    eq(records.report()?.find((r) => r.key === "discord")?.phase, "unobserved");
    loop.start()("waiting");
    loop.stop();
    eq(records.report()?.find((r) => r.key === "discord")?.phase, "stopped");
    eq(timeout(), 3000);
  } finally {
    peer.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("停止中も投稿台帳を読み取り、再起動前の送信中と照合待ちを区別し受領後に解除", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue();
  let db = new DatabaseSync(path);
  let store = new DiscordInbox(db).delivery;
  let calls = 0;
  const observe = async () => {
    await once(q, {
      delivery: {
        intervalMs: 200,
        config: {
          discord: {
            store,
            reviewed: () => null,
            request: () => {
              calls++;
              throw Error("Unexpected request");
            },
          },
        },
      },
    });
    const rows = q.observations.report()!;
    eq(observed(rows.find((r) => r.key === "discord")!).result, "suspended");
    return observed(rows.find((r) => r.key === "discordPosts")!).result;
  };
  try {
    q.requestMode("emergency");
    eq(await observe(), "idle");
    eq(
      store.threads.importInventory(fixture.legacy, fixture.candidate).ok,
      true,
    );
    eq(store.threads.switchOwner(target.issue, "legacy", 0), true);
    const intent = {
      key: "Floorp/discord/900001/1",
      serial: 1,
      target,
      fingerprint: "a".repeat(64),
    };
    eq(store.begin(intent), true);
    db.close();
    db = new DatabaseSync(path);
    store = new DiscordInbox(db).delivery;
    eq(await observe(), "dispatching");
    store.uncertain(intent);
    eq(await observe(), "lookupOnly");
    eq(store.confirm(intent, "discord/44/101"), true);
    eq(await observe(), "idle");
    db.exec("ALTER TABLE discord_posts RENAME TO offline_posts");
    eq(await observe(), "unavailable");
    eq(calls, 0);
    eq(q.mode(), "emergency");
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("緊急停止中も受信台帳の確認中と結果不明を区別し、再起動後に操作や通信を再生しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue();
  let db = new DatabaseSync(path);
  let inbox = new DiscordInbox(db);
  let calls = 0;
  const n = {
    messageId: "891",
    accountId: target.accountId,
    guildId: target.guildId,
    channelId: "77",
    generation: 1,
  };
  const report = async () => {
    await once(q, {
      delivery: {
        intervalMs: 200,
        config: {
          discord: {
            store: inbox.delivery,
            reviewed: () => null,
            request: () => {
              calls++;
              throw Error("Unexpected transport");
            },
          },
        },
      },
    });
    const rows = q.observations.report()!;
    eq(observed(rows.find((r) => r.key === "discord")!).result, "suspended");
    return observed(rows.find((r) => r.key === "discordInbox")!).result;
  };
  try {
    q.requestMode("emergency");
    eq(await report(), "idle");
    eq(inbox.claim(n), true);
    eq(await report(), "waiting");
    eq(inbox.finish(n, "unconfirmed"), true);
    eq(inbox.claim({ ...n, messageId: "892" }), true);
    db.close();
    db = new DatabaseSync(path);
    inbox = new DiscordInbox(db);
    eq(await report(), "unconfirmed");
    eq(inbox.outcome(n), "unconfirmed");
    inbox.withdraw(n);
    eq(await report(), "waiting");
    inbox.withdraw({ ...n, messageId: "892" });
    eq(await report(), "idle");
    eq(
      inbox.delivery.threads.import(fixture.legacy, fixture.candidate).ok,
      true,
    );
    eq(inbox.delivery.threads.switchOwner(target.issue, "legacy", 0), true);
    const status = { ...n, messageId: "893", channelId: target.threadId };
    eq(inbox.claim(status, target.issue) && inbox.begin(status), true);
    const payload = JSON.stringify({
      job: { issue: target.issue },
      reply: { ...status, kind: "status" },
    });
    eq(
      inbox.finish(status, "status", [], { issue: target.issue, payload }),
      true,
    );
    eq(await report(), "waiting");
    eq(inbox.hasStagedReplies(status.messageId), true);
    db.exec("DELETE FROM discord_reply_queue");
    eq(await report(), "unconfirmed");
    eq(q.outbox.pending("discord").length, 0);
    q.outbox.reserveReply(target.issue, status.messageId, payload);
    eq(await report(), "idle");
    db.exec(
      "UPDATE discord_incoming SET reply_binding=NULL WHERE message='893'",
    );
    eq(await report(), "unconfirmed");
    eq(calls, 0);
    eq(q.mode(), "emergency");
  } finally {
    q.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("返信照合は後続ページの不一致を保持し、全件の再確認後だけ解除する", () => {
  const q = new Queue(), db = new DatabaseSync(":memory:");
  try {
    const inbox = new DiscordInbox(db);
    eq(
      inbox.delivery.threads.import(fixture.legacy, fixture.candidate).ok,
      true,
    );
    eq(inbox.delivery.threads.switchOwner(target.issue, "legacy", 0), true);
    const stage = (id: number) => {
      const n = {
        messageId: String(id),
        generation: 1,
        accountId: target.accountId,
        guildId: target.guildId,
        channelId: target.threadId,
      };
      const payload = JSON.stringify({
        job: { issue: target.issue },
        reply: { ...n, kind: "status" },
      });
      eq(
        inbox.claim(n, target.issue) && inbox.begin(n) &&
          inbox.finish(n, "status", [], { issue: target.issue, payload }),
        true,
      );
      if (id !== 1034) {
        q.outbox.reserveReply(target.issue, n.messageId, payload);
      }
      return payload;
    };
    let missing = "";
    for (let id = 1000; id < 1065; id++) {
      const p = stage(id);
      if (id === 1034) missing = p;
    }
    db.exec("DELETE FROM discord_reply_queue");
    const state = () => inbox.delivery.inboxState(q.outbox);
    eq(state(), "waiting");
    stage(1065);
    db.exec("DELETE FROM discord_reply_queue");
    eq(state(), "unconfirmed");
    q.outbox.reserveReply(target.issue, "1034", missing);
    eq(state(), "unconfirmed");
    eq(state(), "unconfirmed");
    eq(state(), "unconfirmed");
    eq(state(), "idle");
    eq(q.outbox.pending("discord").length, 66);
  } finally {
    db.close();
    q.close();
  }
});
