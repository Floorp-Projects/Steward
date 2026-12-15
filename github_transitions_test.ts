import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { githubIssueWriter } from "./github_issue_writer.ts";
import { watchQueue } from "./queue_monitor.ts";
import { followupProof } from "./github_reassessment.ts";
import { monitorServices } from "./service_monitor.ts";
import {
  reassessClosed,
  type ReassessmentSource,
} from "./github_reassessment.ts";
import { DatabaseSync } from "node:sqlite";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { DiscordFixture, target } from "./testing/services.ts";
import legacy from "./legacy.synthetic.json" with { type: "json" };
import { receiver } from "./github.ts";
import { confirmOwnTransition } from "./github_transitions.ts";
import { Queue, REPO } from "./queue.ts";
import { deliverServices, type Services } from "./service_delivery.ts";
import {
  type IssueWriter,
  previewTransition,
  type StateApproval,
} from "./github_transitions.ts";
import { NotSent } from "./outbox.ts";
const first = "2026-12-01T10:00:00Z",
  second = "2026-12-01T10:00:01Z",
  third = "2026-12-01T10:00:02Z";
const bot = { type: "Bot", id: 7 },
  api = "https://api.github.com/repos/" + REPO;
const evidence = { kind: "duplicate", tracker: 55, identical: true } as const;
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + ", got " + a);
}
function scenario(
  name: string,
  test: (s: ReturnType<typeof setup>) => Promise<void>,
) {
  Deno.test(name, async () => {
    Deno.mkdirSync(".test", { recursive: true });
    const file = Deno.makeTempFileSync({ dir: ".test" });
    const s = setup(file);
    try {
      await test(s);
    } finally {
      s.q.close();
      Deno.removeSync(file);
    }
  });
}
function setup(file: string) {
  const q = new Queue(file), signal = new AbortController().signal;
  const initial = {
    issue: 1,
    state: "open",
    author: "User",
    assigned: false,
    updatedAt: first,
  } as const;
  eq(q.github.observe({ ...initial, action: "opened", delivery: "a" }), true);
  eq(q.github.confirm(1, 1, "normal", initial), "queued");
  eq(q.resolve(1, q.revision(1), evidence, "ja"), true);
  const approvals = new Map<number, StateApproval>();
  const saved = new Map<
    string,
    {
      key: string;
      digest: string;
      event: number;
      comment: number;
      updatedAt: string;
    }
  >();
  const events = new Map<string, object>();
  const writes: Parameters<IssueWriter["change"]>[0][] = [];
  const fixture = {
    file,
    q,
    approvals,
    writes,
    events,
    saved,
    lose: false,
    missing: false,
    refuse: false,
    wrongOwner: false,
    eventAt: undefined as string | undefined,
    state: "open",
    at: first,
    assigned: false,
    onRead: () => {},
    restart(old = false) {
      this.q.close();
      if (old) {
        const db = new DatabaseSync(file);
        try {
          db.exec("DROP TABLE github_manual_reviews");
        } finally {
          db.close();
        }
      }
      this.q = new Queue(file);
    },
    pending() {
      return this.q.outbox.pending().filter((o) => o.target === "github");
    },
    async approve(authority?: string) {
      const [op] = this.pending();
      const review = {
        authority,
        botId: bot.id,
        predecessor: op.event === "closed" ? null : 31,
        issueUpdatedAt: this.at,
        locale: "ja" as const,
        evidence: op.event === "closed"
          ? evidence
          : { kind: "recurrence" as const },
      };
      const draft = await previewTransition(op, review);
      approvals.set(op.id, { ...review, approvedDigest: draft.digest });
      return draft;
    },
    pass(
      discord?: Services["discord"],
      client?: (mock: IssueWriter) => IssueWriter,
    ) {
      const w: IssueWriter = {
        guarantee: "conditional-once",
        change: (intent) => {
          if (this.refuse) return Promise.resolve("definitely-not-sent");
          writes.push(intent);
          const event = 30 + writes.length, comment = 40 + writes.length;
          this.at = writes.length === 1 ? second : third;
          this.state = intent.to;
          saved.set(intent.key, {
            key: intent.key,
            digest: intent.digest,
            event,
            comment,
            updatedAt: this.at,
          });
          events.set("/issues/events/" + event, {
            id: event,
            issue: { number: 1, repository_url: api },
            actor: bot,
            event: intent.to === "closed" ? "closed" : "reopened",
            created_at: this.eventAt ?? this.at,
          });
          events.set("/issues/comments/" + comment, {
            id: comment,
            issue_url: api + "/issues/1",
            user: bot,
            body: intent.body,
            created_at: this.at,
          });
          if (this.lose) throw new NotSent("lost after write");
          return Promise.resolve("submitted");
        },
        inspect: (key) =>
          Promise.resolve(this.missing ? null : saved.get(key) ?? null),
      };
      return deliverServices(this.q, {
        discord,
        github: {
          botId: bot.id,
          transitions: {
            writer: client ? client(w) : w,
            reviewed: (id) => approvals.get(id) ?? null,
          },
          request: (req) => {
            eq(req.method, "GET");
            if (req.url === api + "/issues/1") {
              this.onRead();
              return Promise.resolve(
                Response.json({
                  number: 1,
                  repository_url: api,
                  state: this.state,
                  updated_at: this.at,
                  user: { type: "User" },
                  assignees: this.assigned ? [{}] : [],
                  closed_by: this.wrongOwner ? { id: 9, type: "User" } : bot,
                }),
              );
            }
            const record = events.get(req.url.slice(api.length));
            if (!record) throw Error("unplanned read");
            return Promise.resolve(Response.json(record));
          },
        },
      }, signal);
    },
  };
  return fixture;
}
scenario(
  "審査済みのClose・再開は外部の状態変更と案内の両方を読み戻し、応答消失と再起動時も再送しない",
  async (s) => {
    await s.pass();
    eq(s.pending()[0].tries, 0);
    eq(s.q.dashboardJobs()[0].closing, true);
    eq(s.q.pendingGitHubTransition(1), "closed");
    const close = await s.approve();
    eq(close.body.includes("#55"), true);
    s.lose = true;
    await s.pass();
    eq(s.writes.length, 1);
    eq(s.pending()[0].uncertain, true);
    s.restart();
    s.missing = true;
    eq(s.q.dashboardJobs()[0].closing, true);
    eq(s.q.pendingGitHubTransition(1), "closed");
    await s.pass();
    eq(s.writes.length, 1);
    eq(s.pending()[0].uncertain, true);
    s.missing = false;
    const c = s.events.get("/issues/comments/41")!;
    const e = s.events.get("/issues/events/31")!;
    for (
      const mismatch of [
        { body: "unrelated" },
        { user: { type: "User", id: 7 } },
        { issue_url: api + "/issues/2" },
        { created_at: first.replace("10:", "09:") },
      ]
    ) {
      s.events.set("/issues/comments/41", { ...c, ...mismatch });
      await s.pass();
      eq(s.pending()[0].uncertain, true);
    }
    s.events.set("/issues/comments/41", c);
    for (
      const mismatch of [{ event: "reopened" }, { id: 32 }, {
        actor: { type: "User", id: 7 },
      }, { issue: { repository_url: api, number: 2 } }]
    ) {
      s.events.set("/issues/events/31", { ...e, ...mismatch });
      await s.pass();
      eq(s.pending()[0].uncertain, true);
    }
    s.events.set("/issues/events/31", e);
    await s.pass();
    eq(s.pending().length, 0);
    eq(s.q.dashboardJobs()[0].closing, false);
    eq(s.q.pendingGitHubTransition(1), null);
    eq(s.q.reopen(1, "new-report", "internal"), true);
    eq(s.q.dashboardJobs()[0].reopening, true);
    eq(s.q.pendingGitHubTransition(1), "reopened");
    eq(s.q.claimCandidate(), null);
    await s.approve();
    s.wrongOwner = true;
    await s.pass();
    eq(s.writes.length, 1);
    eq(s.pending()[0].uncertain, false);
    s.wrongOwner = false;
    await s.pass();
    eq(s.pending()[0].uncertain, true);
    eq(s.writes.length, 2);
    eq(s.writes[1].predecessor, 31);
    eq(s.writes[1].body.includes("internal"), false);
    s.restart();
    await s.pass();
    eq(s.q.claimCandidate()?.issue, 1);
    eq(s.q.dashboardJobs()[0].reopening, false);
    eq(s.q.pendingGitHubTransition(1), null);
    eq(s.pending().length, 0);
    eq(s.writes.length, 2);
  },
);
for (
  const race of [
    "approval",
    "owner",
    "changed",
    "cancelled",
    "conflict",
    "revoked",
    "edited",
  ]
) {
  scenario("古い完了予約を適用しない " + race, async (s) => {
    await s.approve();
    if (race === "approval") {
      s.approvals.values().next().value!.approvedDigest = "stale";
    }
    if (race === "owner") s.assigned = true;
    if (race === "changed") s.at = second;
    if (race === "conflict") s.refuse = true;
    if (race === "cancelled") {
      s.onRead = () => {
        s.q.requestMode("emergency");
        s.q.requestMode("running");
      };
    }
    if (race === "revoked") {
      s.onRead = () => {
        s.approvals.clear();
      };
    }
    if (race === "edited") {
      s.onRead = () => {
        s.q.github.observe({
          action: "edited",
          state: "open",
          assigned: false,
          issue: 1,
          updatedAt: second,
          delivery: "edit",
        });
      };
    }
    await s.pass();
    eq(s.writes.length, 0);
    eq(s.pending()[0].uncertain, false);
  });
}
scenario("終了済みの人間の操作は、再調査の提案に限定", async (s) => {
  await s.approve();
  eq(s.q.observeHumanState(1, "closed", 1), true);
  eq(s.q.reopen(1, "new-info", "detail"), false);
  await s.pass();
  eq(s.writes.length, 0);
  eq(s.q.get(1)?.hold, "human-closed");
  eq(s.q.history().at(-1)?.event, "reopen-proposed");
});
async function echo(s: ReturnType<typeof setup>, botId = bot.id) {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const action = s.state === "open" ? "reopened" : "closed";
  const body = new TextEncoder().encode(JSON.stringify({
    installation: { id: 17 },
    sender: { type: "Bot", id: botId },
    repository: { full_name: REPO },
    issue: {
      number: 1,
      state: s.state,
      updated_at: s.at,
      closed_at: s.eventAt,
      assignees: [],
    },
    action,
  }));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
    .toHex();
  const result = await receiver(s.q, key, 17)(
    new Request("http://localhost/hooks/github", {
      method: "POST",
      body,
      headers: {
        "x-github-event": "issues",
        "x-github-delivery": "echo-" + action,
        "x-hub-signature-256": "sha256=" + sig,
      },
    }),
  );
  eq(result.status, 202);
}
function certify(s: ReturnType<typeof setup>, event: number) {
  return confirmOwnTransition(s.q, 1, confirmation(s, event));
}
function confirmation(
  s: ReturnType<typeof setup>,
  event: number,
): Parameters<typeof confirmOwnTransition>[2] {
  return {
    botId: bot.id,
    request: () =>
      Promise.resolve(
        Response.json({
          number: 1,
          repository_url: api,
          state: s.state,
          updated_at: s.at,
          assignees: [],
          closed_by: bot,
        }),
      ),
    latest: () =>
      Promise.resolve({
        repo: REPO,
        issue: 1,
        botId: bot.id,
        action: s.state === "closed" ? "closed" : "reopened",
        event,
        updatedAt: s.at,
      }),
  };
}
scenario(
  "署名付きの自 Bot の開閉通知を最新の受領と照合し、再起動後に再発を引き継ぐ",
  async (s) => {
    await s.approve();
    s.lose = true;
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), false);
    s.approvals.clear();
    s.restart();
    await s.pass();
    eq(s.pending().length, 0);
    eq(s.writes.length, 1);
    eq(await certify(s, 21), false);
    eq(s.q.reopen(1, "opened-again", "changed"), false);
    eq(await certify(s, 31), true);
    eq(await certify(s, 31), false);
    s.restart();
    eq(s.q.reopen(1, "opened-again", "changed"), true);
    eq(s.q.resolve(1, s.q.revision(1), evidence, "ja"), false);
    eq(s.q.claimCandidate(), null);
    s.at = "2026-12-01T10:00:02Z";
    await s.approve();
    s.lose = false;
    await s.pass();
    eq(s.writes.length, 2);
    eq(s.writes[1].updatedAt, s.at);
    eq(s.pending().length, 0);
    eq(s.q.claimCandidate(), null);
    await echo(s);
    eq(await certify(s, 31), false);
    eq(await certify(s, 32), true);
    eq(s.q.claimCandidate()?.issue, 1);
    eq(s.q.github.approvedVersion(1), s.at);
  },
);
scenario("別 Bot による変更を自分の完了として引き取らない", async (s) => {
  await s.approve();
  await s.pass();
  await echo(s, 9);
  eq(await certify(s, 31), false);
  eq(
    s.q.github.confirm(1, s.q.github.get(1)!.revision, "normal", {
      issue: 1,
      state: "closed",
      assigned: false,
      updatedAt: s.at,
      author: "User",
    }),
    "closed",
  );
  eq(s.q.reopen(1, "regression", "details"), false);
  eq(s.q.history().at(-1)?.event, "reopen-proposed");
});

for (const pending of [true, false]) {
  scenario(
    "対応する GitHub 受領前に Discord で完了・再開と断定しない 未送信=" +
      pending,
    async (s) => {
      const db = new DatabaseSync(":memory:");
      try {
        const store = new DiscordDeliveryStore(db),
          remote = new DiscordFixture();
        const migrated = JSON.parse(
          JSON.stringify(legacy).replaceAll("900001", "1"),
        );
        eq(store.threads.import(migrated.legacy, migrated.candidate).ok, true);
        eq(store.threads.switchOwner(1, "legacy", 0), true);
        const run = () =>
          s.pass({
            store,
            reviewed: () => ({ ...target, issue: 1 }),
            request: (r) => remote.request(r),
          });
        await run();
        eq(remote.posts.length, 1);
        eq(remote.posts[0].content.includes("着手待ち"), true);
        const paused = s.q.outbox.pending().find((o) =>
          o.event === "closed" && o.target === "discord"
        )!;
        eq(paused.tries, 0);
        if (!pending) {
          await s.approve();
          s.lose = true;
          await run();
          await run();
          eq(remote.posts.length, 1);
          await run();
          eq(remote.posts.length, 2);
          eq(remote.posts[1].content.includes("クローズ"), true);
        }
        eq(s.q.reopen(1, "recur", "changed"), true);
        await run();
        eq(remote.posts.length, 2);
        if (pending) {
          eq(remote.posts[1].content.includes("再調査"), true);
          eq(s.pending().length, 0);
        } else {
          await s.approve();
          await run();
          await run();
          eq(remote.posts.length, 2);
          await run();
          eq(remote.posts.length, 3);
          eq(remote.posts[2].content.includes("再開"), true);
        }
      } finally {
        db.close();
      }
    },
  );
}
scenario(
  "旧版の手動承認は自 Bot の開閉通知が保留中でも再照合し、確定した送信を再生しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(s.q.github.get(1)?.action, "closed");
    eq(s.writes.length, 1);
    s.restart(true);
    eq(s.q.github.get(1)?.action, "legacy");
    eq(await certify(s, 31), false);
    await s.pass();
    eq(s.writes.length, 1);
    eq(s.q.github.get(1)?.revision, 3);
  },
);

function sourceFor(s: ReturnType<typeof setup>, actor = bot) {
  const target = s.q.closedTarget(1);
  if (!target) throw Error("missing review target");
  const review = {
    ...target,
    repo: REPO,
    record: 17,
    actor: actor.id,
    event: 31,
    reason: "recurrence" as const,
  };
  const source: ReassessmentSource = {
    botId: bot.id,
    reviewed: () => review,
    request: (req) => {
      eq(req.url, api + "/issues/1");
      eq(req.method, "GET");
      return Promise.resolve(
        Response.json({
          number: 1,
          repository_url: api,
          state: s.state,
          updated_at: s.at,
          assignees: s.assigned ? [{}] : [],
          closed_by: actor,
        }),
      );
    },
    latest: () => Promise.resolve({ ...review, action: "closed" }),
  };
  return { source, review };
}
scenario(
  "受領確認済みの Close を再評価し再起動後も再開受領まで着手しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), true);
    const { source } = sourceFor(s);
    s.restart();
    eq(await reassessClosed(s.q, 1, 17, source), "queued");
    s.restart();
    eq(await reassessClosed(s.q, 1, 17, source), "held");
    eq(s.pending().length, 1);
    eq(s.q.claimCandidate(), null);
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 32), true);
    eq(s.q.claimCandidate()?.issue, 1);
  },
);
scenario("人間が閉じた場合は異なる根拠が続いても提案は一度だけ", async (s) => {
  await s.approve();
  await s.pass();
  await echo(s, 9);
  eq(
    s.q.github.confirm(1, s.q.github.get(1)!.revision, "normal", {
      issue: 1,
      state: "closed",
      assigned: false,
      updatedAt: s.at,
      author: "User",
    }),
    "closed",
  );
  const { source } = sourceFor(s, { type: "User", id: 9 });
  eq(await reassessClosed(s.q, 1, 17, source), "proposed");
  s.restart();
  eq(s.q.reopen(1, "other", "new evidence"), false);
  eq(await reassessClosed(s.q, 1, 17, source), "held");
  eq(s.q.history().filter((h) => h.event === "reopen-proposed").length, 1);
  eq(s.q.get(1)?.hold, "human-closed");
  eq(s.pending().length, 0);
});
scenario(
  "同秒の別イベント、失効、担当変更、中断、停止と再開の競合を保留する",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), true);
    const { source, review } = sourceFor(s);
    const attempt = (overrides: Partial<ReassessmentSource>) =>
      reassessClosed(s.q, 1, 17, { ...source, ...overrides });
    eq(
      await attempt({
        latest: () =>
          Promise.resolve({ ...review, action: "closed", event: 32 }),
      }),
      "held",
    );
    eq(
      await attempt({ request: () => Promise.reject(Error("offline")) }),
      "held",
    );
    eq(
      await attempt({
        reviewed: () => ({ ...review, intake: review.intake - 1 }),
      }),
      "held",
    );
    s.assigned = true;
    eq(await attempt({}), "held");
    s.assigned = false;
    let active = true;
    eq(
      await attempt({
        reviewed: () => active ? review : null,
        latest: (i, signal) => {
          active = false;
          return source.latest(i, signal);
        },
      }),
      "held",
    );
    const stop = new AbortController();
    eq(
      await reassessClosed(s.q, 1, 17, {
        ...source,
        latest: (i, signal) => {
          stop.abort();
          return source.latest(i, signal);
        },
      }, stop.signal),
      "held",
    );
    eq(
      await attempt({
        latest: (i, signal) => {
          s.q.setMode("emergency");
          eq(s.q.reopen(1, "test", "evidence"), false);
          s.q.setMode("running");
          return source.latest(i, signal);
        },
      }),
      "held",
    );
    eq(s.pending().length, 0);
    eq(s.q.get(1)?.stage, "closed");
  },
);

scenario(
  "再評価中の応答が戻らなくても停止を GET に伝え後続の照合をしない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), true);
    const { source } = sourceFor(s);
    const stop = new AbortController();
    let cancelled = false, reads = 0;
    const result = await reassessClosed(s.q, 1, 17, {
      ...source,
      request: (req) => {
        stop.abort();
        cancelled = req.signal.aborted;
        return new Promise<Response>(() => {});
      },
      latest: (i, signal) => {
        reads++;
        return source.latest(i, signal);
      },
    }, stop.signal);
    eq(result, "held");
    eq(cancelled, true);
    eq(reads, 0);
    eq(s.pending().length, 0);
  },
);
async function cycle(
  q: Queue,
  schedule: Parameters<typeof monitorServices>[1],
) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3000);
  const results: string[] = [];
  try {
    await monitorServices(q, schedule, stop.signal, ({ service, state }) => {
      results.push(service + "/" + state);
      stop.abort();
    });
  } finally {
    clearTimeout(timer);
  }
  return results.join();
}
scenario(
  "巡回で自身の開閉を照合し、審査記録の保留と再起動を越えて再開する",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    const transitions = (event: number) => ({
      transitions: { config: confirmation(s, event), intervalMs: 10 },
    });
    eq(await cycle(s.q, transitions(31)), "transitions/processed");
    const { source } = sourceFor(s);
    const positions: number[] = [];
    const reviews = {
      reassessments: {
        config: {
          ...source,
          next: (after: number) => {
            positions.push(after);
            return Promise.resolve(
              after === 17 ? null : { issue: 1, record: after === 0 ? 12 : 17 },
            );
          },
        },
        intervalMs: 10,
      },
    };
    eq(await cycle(s.q, reviews), "reassessments/waiting");
    eq(s.pending().length, 0);
    s.restart();
    eq(await cycle(s.q, reviews), "reassessments/processed");
    eq(s.pending().length, 1);
    s.restart();
    eq(await cycle(s.q, reviews), "reassessments/idle");
    eq(positions.join(), "0,12,17");
    eq(s.q.claimCandidate(), null);
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await cycle(s.q, transitions(32)), "transitions/idle");
    eq(s.q.claimCandidate(), null);
    eq(await cycle(s.q, transitions(32)), "transitions/processed");
    eq(s.q.claimCandidate()?.issue, 1);
    eq(s.writes.length, 2);
  },
);
scenario(
  "審査台帳が応答しなくても開閉確認を続け、終了時は未処理位置を保持",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    let aborted = false;
    const result = await cycle(s.q, {
      transitions: { config: confirmation(s, 31), intervalMs: 10 },
      reassessments: {
        config: {
          botId: bot.id,
          reviewed: () => null,
          request: () => Promise.reject(),
          latest: () => Promise.resolve(null),
          next: (_, signal) => {
            signal.addEventListener("abort", () => aborted = true);
            return new Promise<never>(() => {});
          },
        },
        intervalMs: 10,
      },
    });
    eq(result, "transitions/processed");
    eq(aborted, true);
    eq(s.q.progress.read("reassessments")?.position, 0);
    eq(s.q.closedTarget(1)?.ownedEvent, 31);
  },
);
scenario(
  "開閉の受領照合中に監視を止めたら遅い成功を採用せず次回に回す",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    const stop = new AbortController();
    const original = confirmation(s, 31);
    await monitorServices(
      s.q,
      {
        transitions: {
          intervalMs: 10,
          config: {
            ...original,
            latest: (i, signal) => {
              stop.abort();
              return original.latest(i, signal);
            },
          },
        },
      },
      stop.signal,
      () => stop.abort(),
    );
    eq(s.q.progress.read("transitions")?.position, 0);
    eq(s.q.closedTarget(1), undefined);
    eq(s.q.github.stateWrites.nextNotice(0, bot.id), 1);
    s.restart();
    eq(
      await cycle(s.q, { transitions: { intervalMs: 10, config: original } }),
      "transitions/processed",
    );
  },
);
scenario(
  "再評価巡回は逆行する記録、運転切替前の一覧、異なる Bot の設定で進まない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), true);
    const { source } = sourceFor(s);
    const q = s.q;
    eq(q.progress.advance(q.progress.read("reassessments")!, 12), true);
    const run = (next: () => Promise<{ issue: number; record: number }>) =>
      cycle(q, {
        reassessments: { intervalMs: 10, config: { ...source, next } },
      });
    eq(
      await run(() => Promise.resolve({ issue: 1, record: 12 })),
      "reassessments/unavailable",
    );
    eq(
      await run(() => {
        q.setMode("paused");
        q.setMode("running");
        return Promise.resolve({ issue: 1, record: 17 });
      }),
      "reassessments/waiting",
    );
    eq(q.progress.read("reassessments")?.position, 12);
    let error = false, reads = 0;
    try {
      await cycle(q, {
        transitions: { config: confirmation(s, 31), intervalMs: 10 },
        reassessments: {
          intervalMs: 10,
          config: {
            ...source,
            botId: 9,
            next: () => {
              reads++;
              return Promise.resolve(null);
            },
          },
        },
      });
    } catch (e) {
      error = e instanceof Error && e.message === "Inconsistent GitHub bot";
    }
    eq(error, true);
    eq(reads, 0);
    eq(s.pending().length, 0);
  },
);
for (
  const race of [
    "none",
    "edited",
    "deleted",
    "different-approval",
    "lost-after-write",
  ]
) {
  scenario(
    "終了後の追加情報を審査した版に限り再開を送信 " + race,
    async (s) => {
      await s.approve();
      await s.pass();
      await echo(s);
      eq(await certify(s, 31), true);
      const notice = {
        issue: 1,
        comment: 51,
        reporter: 23,
        created: third,
        updated: third,
        seen: third,
        delivery: "post",
        action: "created" as const,
        eligible: true,
      };
      eq(s.q.github.followups.observe(notice, true), true);
      const { source, review } = sourceFor(s);
      const request = (req: Request) => {
        eq(req.method, "GET");
        if (req.url === api + "/issues/1") {
          return Promise.resolve(
            Response.json({
              number: 1,
              repository_url: api,
              state: "closed",
              updated_at: third,
              user: { type: "User", id: 23 },
              assignees: [],
              closed_by: bot,
              title: "synthetic",
              body: null,
            }),
          );
        }
        eq(req.url, api + "/issues/comments/51");
        return Promise.resolve(
          Response.json({
            id: 51,
            issue_url: api + "/issues/1",
            created_at: third,
            updated_at: third,
            user: { type: "User", id: 23 },
            body: "synthetic followup",
          }),
        );
      };
      const proof = await followupProof(s.q, review, 51, request);
      if (!proof) throw Error("Missing proof");
      eq(
        await reassessClosed(s.q, 1, 17, {
          ...source,
          request,
          reviewed: () => ({ ...review, followup: proof }),
        }),
        "queued",
      );
      s.restart();
      s.at = race === "different-approval" ? second : third;
      await s.approve();
      s.lose = race === "lost-after-write";
      let changed = false;
      if (race === "deleted" || race === "edited") {
        s.onRead = () => {
          changed = s.q.github.followups.observe({
            ...notice,
            delivery: "changed",
            action: race,
            eligible: race === "edited",
          }, true) === true;
        };
      }
      await s.pass();
      eq(changed, race === "edited" || race === "deleted");
      if (race === "lost-after-write") {
        eq(s.pending()[0].uncertain, true);
        eq(
          s.q.github.followups.observe({
            ...notice,
            delivery: "late-delete",
            action: "deleted",
            eligible: false,
          }, true),
          true,
        );
        s.approvals.clear();
        s.restart();
        await s.pass();
        eq(s.pending().length, 0);
      }
      const sent = race === "none" || race === "lost-after-write";
      eq(s.writes.length, sent ? 2 : 1);
      eq(s.q.claimCandidate(), null);
      if (sent) {
        await echo(s);
        eq(await certify(s, 32), true);
        eq(s.q.claimCandidate()?.issue, 1);
      } else {
        eq(s.pending().length, 1);
        eq(s.pending()[0].uncertain, false);
      }
    },
  );
}
scenario(
  "自 Bot の終了直後に追記された場合は終了受領、現在の報告者、コメント、時刻を照合",
  async (s) => {
    await s.approve();
    await s.pass();
    const notice = {
      issue: 1,
      comment: 51,
      reporter: 23,
      created: third,
      updated: third,
      seen: third,
      delivery: "before-close",
      action: "created" as const,
      eligible: true,
    };
    eq(s.q.github.followups.observe(notice, true, second), true);
    s.restart();
    await echo(s);
    const report = {
      number: 1,
      repository_url: api,
      state: "closed",
      updated_at: third,
      closed_at: second,
      assignees: [],
      closed_by: bot,
      user: { type: "User", id: 23 },
      title: "synthetic",
      body: null,
    };
    const comment = {
      id: 51,
      issue_url: api + "/issues/1",
      created_at: third,
      updated_at: third,
      user: report.user,
      body: "synthetic-comment",
    };
    const run = (
      issuePatch: object = {},
      commentPatch: object = {},
      event = 31,
      edit = false,
    ) =>
      confirmOwnTransition(s.q, 1, {
        ...confirmation(s, event),
        request: (req) => {
          eq(req.method, "GET");
          if (req.url === api + "/issues/1") {
            return Promise.resolve(Response.json({ ...report, ...issuePatch }));
          }
          eq(req.url, api + "/issues/comments/51");
          if (edit) {
            eq(
              s.q.github.followups.observe(
                { ...notice, action: "edited", delivery: "second-edit" },
                true,
                second,
              ),
              true,
            );
          }
          return Promise.resolve(
            Response.json({ ...comment, ...commentPatch }),
          );
        },
      });
    eq(await run({ closed_at: third }), false);
    eq(await run({ closed_at: undefined }), false);
    eq(await run({ user: { type: "User", id: 42 } }), false);
    eq(await run({ updated_at: "2026-12-01T10:00:03Z" }), false);
    eq(await run({}, { issue_url: api + "/issues/2" }), false);
    eq(await run({}, {}, 32), false);
    eq(await run({}, {}, 31, true), false);
    eq(s.q.github.followups.waiting(), false);
    eq(s.q.claimCandidate(), null);
    s.restart();
    eq(await run(), true);
    eq(s.q.closedTarget(1)?.ownedEvent, 31);
    eq(s.q.github.followups.list()[0]?.version, 2);
    eq(s.q.get(1)?.stage, "closed");
    eq(s.writes.length, 1);
    eq(s.q.claimCandidate(), null);
  },
);
scenario(
  "Bot の終了と案内の時刻が異なる場合は案内の時刻で開閉履歴を代用しない",
  async (s) => {
    s.eventAt = first;
    await s.approve();
    await s.pass();
    await echo(s);
    s.restart();
    const base = confirmation(s, 31);
    const run = (closedAt: string, updatedAt: string) =>
      confirmOwnTransition(s.q, 1, {
        ...base,
        request: () =>
          Promise.resolve(
            Response.json({
              number: 1,
              repository_url: api,
              state: "closed",
              updated_at: second,
              assignees: [],
              closed_by: bot,
              closed_at: closedAt,
            }),
          ),
        latest: () =>
          Promise.resolve({
            repo: REPO,
            issue: 1,
            botId: bot.id,
            action: "closed",
            event: 31,
            updatedAt,
          }),
      });
    eq(await run(second, second), false);
    eq(await run(first, second), false);
    eq(await run(first, first), true);
    eq(s.q.closedTarget(1)?.closedAt, first);
    eq(s.q.closedTarget(1)?.updatedAt, second);
    eq(s.q.github.stateWrites.ownedClose(1)?.updatedAt, second);
  },
);

function earlyClose(s: ReturnType<typeof setup>) {
  eq(
    s.q.github.followups.observe(
      {
        issue: 1,
        comment: 51,
        reporter: 23,
        created: third,
        updated: third,
        seen: third,
        delivery: "before-close",
        action: "created",
        eligible: true,
      },
      true,
      second,
    ),
    true,
  );
}
scenario(
  "終了後の追記を受けた後は古い読戻しで承認済みの終了を送信しない",
  async (s) => {
    await s.approve();
    s.onRead = () => {
      s.onRead = () => {};
      earlyClose(s);
    };
    await s.pass();
    eq(s.writes.length, 0);
    s.restart();
    await s.pass();
    eq(s.writes.length, 0);
    eq(s.pending().length, 1);
  },
);
scenario(
  "終了後の追記を受けた後も応答消失した終了の照合は再起動後に継続する",
  async (s) => {
    await s.approve();
    s.lose = true;
    await s.pass();
    eq(s.pending()[0].uncertain, true);
    earlyClose(s);
    s.restart();
    s.missing = true;
    await s.pass();
    eq(s.pending()[0].uncertain, true);
    s.missing = false;
    await s.pass();
    eq(s.pending().length, 0);
    eq(s.writes.length, 1);
  },
);

scenario(
  "終了確認待ちの GitHub 操作は配信先選択後でも試行を消費しない",
  async (s) => {
    let calls = 0;
    await s.q.outbox.drainRoutes(
      () => {
        earlyClose(s);
        return {
          lookup: () => ({ kind: "unknown" }),
          apply: () => {
            calls++;
            return "unexpected";
          },
        };
      },
      false,
      "github",
    );
    eq(calls, 0);
    eq(s.pending()[0].tries, 0);
  },
);
scenario(
  "配信の予約後に終了後通知が届けば直前確認で失効し未到達の確証後も再送しない",
  async (s) => {
    const mode = s.q.modeRevision();
    let before = false, after = true, applies = 0, reads = 0;
    const run = () =>
      s.q.outbox.drainRoutes(
        () => ({
          lookup: () => {
            reads++;
            return { kind: "absent" };
          },
          apply: (_, op) => {
            applies++;
            before = s.q.outbox.canDispatch(op, mode);
            earlyClose(s);
            after = s.q.outbox.canDispatch(op, mode);
            throw Error("interrupted");
          },
        }),
        false,
        "github",
      );
    await run();
    eq(before, true);
    eq(after, false);
    s.restart();
    await run();
    eq(reads, 1);
    eq(s.pending()[0].uncertain, false);
    await run();
    eq(applies, 1);
    eq(s.pending()[0].tries, 1);
  },
);

scenario(
  "履歴照会の途中で担当が付いた Close を確定せず、再評価時も再開を予約しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    const base = confirmation(s, 31);
    eq(
      await confirmOwnTransition(s.q, 1, {
        ...base,
        request: async (req) =>
          Response.json({
            ...await (await base.request(req)).json(),
            assignees: s.assigned ? [{}] : [],
          }),
        latest: (n, signal) => {
          s.assigned = true;
          return base.latest(n, signal);
        },
      }),
      false,
    );
    s.assigned = false;
    s.restart();
    eq(await certify(s, 31), true);
    const { source } = sourceFor(s);
    eq(
      await reassessClosed(s.q, 1, 17, {
        ...source,
        latest: (n, signal) => {
          s.assigned = true;
          return source.latest(n, signal);
        },
      }),
      "held",
    );
    eq(s.pending().length, 0);
    s.assigned = false;
    s.restart();
    eq(await reassessClosed(s.q, 1, 17, source), "queued");
    eq(s.pending().length, 1);
  },
);

scenario(
  "開閉の履歴照会中に同秒で変わった本文や投稿者、二度目の取得不能は確定しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    const base = confirmation(s, 31);
    for (
      const patch of [
        { body: "" },
        { title: "edited" },
        { user: { type: "User", id: 47 } },
        { closed_by: { type: "User", id: 88 } },
        null,
      ]
    ) {
      let reads = 0;
      eq(
        await confirmOwnTransition(s.q, 1, {
          ...base,
          request: async (req) => {
            const row = {
              ...await (await base.request(req)).json(),
              body: null,
              title: "first",
              user: { type: "User", id: 23 },
            };
            if (++reads === 1) return Response.json(row);
            if (!patch) throw Error("offline");
            return Response.json({ ...row, ...patch });
          },
        }),
        false,
      );
      eq(reads, 2);
    }
    eq(await certify(s, 31), true);
    eq(s.writes.length, 1);
  },
);

scenario(
  "開閉巡回は最新の本人イベントだけを受理し、欠落や旧照会では再投稿しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    const seen = new Set<string>();
    for (
      const patch of [
        { nonce: "old" },
        { authority: "different" },
        { botId: 42 },
        { event: 30 },
        { issue: 2 },
        { action: "reopened" },
        { updatedAt: first },
        { extra: 1 },
        {},
      ]
    ) {
      s.restart();
      const stop = new AbortController();
      let count = 0, valid = false;
      const states: string[] = [];
      const base = confirmation(s, 31);
      await watchQueue(
        [
          "transitions",
          s.file,
          "5",
          "https://review.invalid",
          "observer",
          "1000",
          "7",
        ],
        stop.signal,
        (state) => {
          states.push(state);
          if (state !== "idle" || states.length > 2) stop.abort();
        },
        (req, i) => base.request(new Request(req, i)),
        async (req) => {
          count++;
          const nonce = req.headers.get("X-Steward-Nonce");
          valid = !!nonce && !seen.has(nonce) && req.method === "GET" &&
            !req.body &&
            req.url === "https://review.invalid/v1/transitions/latest/1";
          if (nonce) seen.add(nonce);
          return Response.json({
            ...await base.latest(1, req.signal),
            nonce,
            authority: "observer",
            ...patch,
          });
        },
      );
      eq(count, 1);
      eq(valid, true);
      const ok = !Object.keys(patch).length;
      eq(states.at(-1), ok ? "processed" : "waiting");
      eq(s.q.closedTarget(1)?.ownedEvent === 31, ok);
      eq(s.writes.length, 1);
    }
  },
);

scenario(
  "終了案件の審査記録を非同期で二度確認し、読取中の停止・取消・変更で再開しない",
  async (s) => {
    await s.approve();
    await s.pass();
    await echo(s);
    eq(await certify(s, 31), true);
    const { source, review } = sourceFor(s);
    for (const phase of [1, 2]) {
      const stop = new AbortController();
      let reads = 0, publicReads = 0;
      eq(
        await reassessClosed(s.q, 1, 17, {
          ...source,
          request: (req) => {
            publicReads++;
            return source.request(req);
          },
          reviewed: (_, signal) => {
            if (++reads !== phase) return Promise.resolve(review);
            stop.abort();
            eq(signal.aborted, true);
            return new Promise(() => {});
          },
        }, stop.signal),
        "held",
      );
      eq(reads, phase);
      eq(publicReads, phase === 1 ? 0 : 2);
    }
    for (
      const patch of [null, { event: 42 }, { reason: "regression" as const }]
    ) {
      let reads = 0;
      eq(
        await reassessClosed(s.q, 1, 17, {
          ...source,
          reviewed: () =>
            Promise.resolve(
              ++reads === 1 ? review : patch ? { ...review, ...patch } : null,
            ),
        }),
        "held",
      );
      eq(reads, 2);
      eq(s.pending().length, 0);
    }
    eq(
      await reassessClosed(s.q, 1, 17, {
        ...source,
        reviewed: () => Promise.resolve(review),
      }),
      "queued",
    );
    eq(s.pending().length, 1);
  },
);

for (const human of [true, false]) {
  scenario(
    "独立再評価の巡回は記録の変更・一覧取得失敗を区別し、再起動でも一度だけ反映 human=" +
      human,
    async (s) => {
      await s.approve();
      await s.pass();
      const actor = human ? { type: "User", id: 9 } : bot;
      await echo(s, actor.id);
      if (human) {
        eq(
          s.q.github.confirm(1, s.q.github.get(1)!.revision, "normal", {
            issue: 1,
            state: "closed",
            assigned: false,
            updatedAt: s.at,
            author: "User",
          }),
          "closed",
        );
      } else eq(await certify(s, 31), true);
      const { source } = sourceFor(s, actor);
      const target = s.q.closedTarget(1)!;
      const review = {
        ...target,
        actor: actor.id,
        event: 31,
        reason: "recurrence",
      };
      const seen = new Set<string>();
      async function pass(mode: "changed" | "offline" | "end" | "ok") {
        s.restart();
        const calls: string[] = [];
        const stop = new AbortController();
        let result = "", valid = true;
        const timer = setTimeout(() => stop.abort(), 3000);
        try {
          await watchQueue(
            [
              "reassessments",
              s.file,
              "100",
              "https://review.invalid",
              "registry",
              "1000",
              "7",
            ],
            stop.signal,
            (state) => {
              result = state;
              stop.abort();
            },
            (req, i) => source.request(new Request(req, i)),
            (req) => {
              const nonce = req.headers.get("X-Steward-Nonce");
              valid &&= !!nonce && !seen.has(nonce) && req.method === "GET" &&
                !req.body &&
                req.url.startsWith("https://review.invalid/v1/reassessments/");
              if (nonce) seen.add(nonce);
              const key = req.url.split("/").slice(-2).join("/");
              calls.push(key);
              const reply = (data: object) =>
                Promise.resolve(
                  Response.json({
                    authority: "registry",
                    repo: REPO,
                    nonce,
                    botId: 7,
                    ...data,
                  }),
                );
              if (key === "after/0") {
                return reply({ after: 0, entry: { record: 17, issue: 1 } });
              }
              if (key === "after/17") {
                return mode === "offline"
                  ? Promise.reject(Error("offline"))
                  : reply({ after: 17, entry: null });
              }
              if (key === "latest/1") {
                return reply({
                  issue: 1,
                  event: 31,
                  actor: actor.id,
                  action: "closed",
                  updatedAt: s.at,
                });
              }
              if (key === "records/17") {
                return reply({
                  record: 17,
                  review: mode === "changed" && calls.length === 4
                    ? { ...review, reason: "regression" }
                    : review,
                });
              }
              return Promise.reject(Error("unexpected path"));
            },
          );
        } finally {
          clearTimeout(timer);
        }
        eq(valid, true);
        return { calls: calls.join(), result };
      }
      const sequence = "after/0,records/17,latest/1,records/17";
      const held = await pass("changed");
      eq(held.calls, sequence);
      eq(held.result, "waiting");
      eq(s.q.closedTarget(1)?.revision, target.revision);
      eq((await pass("offline")).result, "unavailable");
      eq(s.q.progress.read("reassessments")?.position, 17);
      eq((await pass("end")).result, "idle");
      eq(s.q.progress.read("reassessments")?.position, 0);
      const accepted = await pass("ok");
      eq(accepted.calls, sequence);
      eq(accepted.result, "processed");
      await pass("end");
      eq((await pass("ok")).calls, "after/0");
      eq(
        s.q.history().filter((h) => h.event === "reopen-proposed").length,
        human ? 1 : 0,
      );
      eq(s.pending().length, human ? 0 : 1);
      eq(s.writes.length, 1);
    },
  );
}

scenario(
  "完了承認の先行イベントが照会中に変われば同じ承認ハッシュでも送信しない",
  async (s) => {
    await s.approve();
    s.onRead = () => {
      s.approvals.values().next().value!.predecessor = 99;
    };
    await s.pass();
    eq(s.writes.length, 0);
    eq(s.pending()[0].uncertain, false);
  },
);
scenario(
  "完了応答の消失後に元予約の内容が異なる場合は受領を確定しない",
  async (s) => {
    await s.approve();
    s.lose = true;
    await s.pass();
    const op = s.pending()[0];
    eq(op.uncertain, true);
    s.restart();
    s.approvals.clear();
    const db = new DatabaseSync(s.file);
    try {
      const replace = db.prepare("UPDATE operations SET payload=? WHERE id=?");
      replace.run(
        JSON.stringify({ ...JSON.parse(op.payload), other: true }),
        op.id,
      );
      await s.pass();
      eq(s.pending()[0]?.uncertain, true);
      replace.run(op.payload, op.id);
      const original =
        db.prepare("SELECT intent FROM github_state_writes WHERE operation=?")
          .get(op.id)!.intent;
      const update = db.prepare(
        "UPDATE github_state_writes SET intent=? WHERE operation=?",
      );
      update.run('{"key":"different",' + String(original).slice(1), op.id);
      await s.pass();
      eq(s.pending()[0]?.uncertain, true);
      update.run(original, op.id);
      await s.pass();
      eq(s.pending().length, 0);
      eq(s.writes.length, 1);
    } finally {
      db.close();
    }
  },
);

scenario(
  "条件付き開閉クライアントは同じ実行先の照会と GitHub の両記録だけで応答消失から復旧",
  async (s) => {
    const origin = "https://state.invalid";
    const seen = new Set<string>();
    let state = "missing", calls = 0;
    const client = (host = origin) => (mock: IssueWriter) =>
      githubIssueWriter(host, bot.id, async (req) => {
        calls++;
        eq(req.redirect, "error");
        eq(req.credentials, "omit");
        eq(req.cache, "no-store");
        const op = s.pending()[0];
        eq(req.url, origin + "/v1/github/" + REPO + "/transitions/1/" + op.id);
        if (req.method === "POST") {
          const { intent } = await req.json();
          eq(intent.authority, origin);
          eq(intent.body.includes("internal"), false);
          eq(Object.hasOwn(intent, "payload"), false);
          await mock.change(intent, req.signal);
          throw Error("lost");
        }
        eq(req.method, "GET");
        const nonce = req.headers.get("x-steward-nonce")!;
        eq(!!nonce && !seen.has(nonce), true);
        seen.add(nonce);
        const proof = s.saved.get("Floorp/github/1/" + op.id)!;
        const result = { ...proof, nonce, authority: origin, botId: bot.id };
        if (state === "missing") return new Response(null, { status: 404 });
        if (state === "stale") {
          return Response.json({ ...result, nonce: "previous" });
        }
        if (state === "partial") {
          return Response.json({ ...result, comment: null });
        }
        if (state === "other") {
          return Response.json({
            ...result,
            authority: "https://other.invalid",
          });
        }
        if (state === "changed") {
          return Response.json({
            ...result,
            digest: "sha256:" + "0".repeat(64),
          });
        }
        if (state === "duplicate") {
          return new Response('{"event":1,' + JSON.stringify(result).slice(1), {
            headers: { "content-type": "application/json" },
          });
        }
        return Response.json(result);
      });
    for (const round of [1, 2]) {
      if (round === 2) eq(s.q.reopen(1, "new-report", "internal"), true);
      state = "missing";
      const draft = await s.approve(origin);
      const before = calls;
      await s.pass(
        undefined,
        () =>
          githubIssueWriter(origin, bot.id + 1, () => {
            calls++;
            throw Error("unexpected");
          }),
      );
      eq(s.pending()[0].tries, 0);
      await s.pass(undefined, client("https://other.invalid"));
      eq(calls, before);
      await s.pass(undefined, client());
      eq(s.writes.length, round);
      eq(s.pending()[0].uncertain, true);
      s.restart();
      s.approvals.clear();
      const sent = calls;
      await s.pass(undefined, client("https://other.invalid"));
      eq(calls, sent);
      for (
        state of [
          "missing",
          "stale",
          "partial",
          "other",
          "changed",
          "duplicate",
        ]
      ) {
        await s.pass(undefined, client());
        eq(s.pending()[0]?.uncertain, true);
      }
      state = "valid";
      const path = "/issues/comments/" + s.saved.get(draft.key)!.comment;
      const original = s.events.get(path)!;
      s.events.set(path, { ...original, body: "different" });
      await s.pass(undefined, client());
      eq(s.pending()[0]?.uncertain, true);
      s.events.set(path, original);
      await s.pass(undefined, client());
      eq(s.pending().length, 0);
      eq(s.writes.length, round);
      eq(calls, sent + 8);
    }
  },
);

scenario(
  "開閉の復旧コピーは元予約・案内・先行イベント・世代を突き合わせる",
  async (s) => {
    function inspect(sql = "") {
      const copy = Deno.makeTempFileSync({ dir: ".test" });
      try {
        s.q.close();
        try {
          snapshotDigest(s.file);
          Deno.copyFileSync(s.file, copy);
        } finally {
          s.q = new Queue(s.file);
        }
        if (sql) {
          const db = new DatabaseSync(copy);
          try {
            db.exec(sql);
          } finally {
            db.close();
          }
        }
        const digest = snapshotDigest(copy);
        const result = inspectSnapshot(copy, digest);
        eq(snapshotDigest(copy), digest);
        return result;
      } finally {
        Deno.removeSync(copy);
      }
    }
    await s.approve();
    s.lose = true;
    await s.pass();
    eq(inspect()?.issueTransitions.pending, 1);
    eq(inspect("DELETE FROM github_state_writes"), null);
    eq(inspect("UPDATE github_state_writes SET generation=generation+1"), null);
    eq(
      inspect(
        "UPDATE operations SET payload='{}' WHERE target='github' AND event='closed'",
      ),
      null,
    );
    await s.pass();
    eq(s.q.reopen(1, "new-report", "internal"), true);
    await s.approve();
    await s.pass();
    const waiting = inspect();
    eq(waiting?.issueTransitions.confirmed, 1);
    eq(waiting?.issueTransitions.pending, 1);
    eq(waiting?.releaseAllowed, false);
    await s.pass();
    eq(inspect()?.issueTransitions.confirmed, 2);
    const close = " WHERE target='github' AND event='closed'";
    for (
      const sql of [
        "DELETE FROM operations",
        "UPDATE operations SET receipt=json_set(receipt,'$.event',99)",
        "UPDATE operations SET receipt=json_set(receipt,'$.comment',42)",
        "UPDATE operations SET receipt=json_set(receipt,'$.eventAt','2027-01-01T00:00:00Z')",
      ]
    ) eq(inspect(sql + close), null);
    eq(s.writes.length, 2);
  },
);
