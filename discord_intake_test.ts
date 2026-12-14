import { discordGateway } from "./discord_gateway.ts";
import { attachDiscordSocket } from "./discord_socket.ts";
import { MockServices } from "./outbox.ts";
import { deliverServices } from "./service_delivery.ts";
import { DiscordFixture } from "./testing/services.ts";
import { DatabaseSync } from "node:sqlite";
import { opened, sample } from "./demo.ts";
import {
  DiscordInbox,
  type DiscordInputs,
  type DiscordNotice,
  receiveDiscord,
  replySuperseded,
} from "./discord_intake.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { Queue } from "./queue.ts";
import { target } from "./testing/services.ts";
import { MockGVisor, Worker } from "./worker.ts";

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
async function scenario(fn: (s: ReturnType<typeof setup>) => Promise<void>) {
  const s = setup();
  try {
    await fn(s);
  } finally {
    s.close();
  }
}

Deno.test("Discord の新着だけを読み直して状況・優先度・運転を共通権限で処理する", () =>
  scenario(async ({ send, q, worker, host, fake }) => {
    check(
      (await send("/pause", { source: "history" })).kind === "denied" &&
        fake.calls === 0,
    );
    const status = await send("この件の状況は？");
    check(status.kind === "status" && status.text.includes("添付 2 件"));
    check(
      (await send(priority)).kind === "accepted" && q.get(issue)?.manual === 1,
    );
    check(
      (await send("一時停止して")).kind === "accepted" && q.mode() === "paused",
    );
    check(
      (await send("/resume")).kind === "accepted" && q.mode() === "running",
    );
    check(
      (await send("人間に引き継いで", { reviewedRevision: status.revision }))
        .kind === "denied",
    );
    check(worker.start()?.issue === issue);
    host.confirm = false;
    check(
      (await send("人間に引き継いで", { reviewedRevision: q.revision(issue) }))
        .kind === "accepted",
    );
    check(q.get(issue)?.stage === "working" && !q.claimCandidate());
    host.confirm = true;
    check(worker.recover() && q.get(issue)?.hold === "handoff");
    check(
      q.audits().some((a) =>
        a.actor === "discord/55" && a.action === "handoff" && a.allowed === 1
      ),
    );
  }));

Deno.test("再調査は確認済みの案件版を要求し、添付の有無で操作と確認を区別する", () =>
  scenario(async ({ q, send, inbox, fake, db }) => {
    const job = q.claim()!;
    q.release(job, "checkpoint", { stage: "qa", sha: sample.sha });
    q.expect(issue, sample.sha, sample.run);
    const cmd = "この件を再調査して";
    check((await send(cmd)).kind === "clarify");
    check(
      (await send("もう少し調べて", { messageId: "202" })).kind === "clarify",
    );
    fake.message.attachments = [{ id: "888", filename: "synthetic-report" }, {
      id: "889",
    }];
    check((await send("/emergency", { messageId: "203" })).kind === "clarify");
    check(
      (await send(cmd, {
        messageId: "204",
        reviewedRevision: q.revision(issue),
      })).kind === "clarify",
    );
    const rows = inbox.candidates(q, target);
    check(rows.length === 4 && rows[2].attachments.join() === "888,889");
    check(q.mode() === "running" && q.get(issue)?.stage === "qa");
    const data = JSON.stringify(
      db.prepare("SELECT * FROM discord_incoming").all(),
    );
    check(
      !data.includes("synthetic-report") && !data.includes(cmd) &&
        !data.includes("もう少し"),
    );
    check(
      inbox.completeCandidate(q, target, "203") &&
        !inbox.completeCandidate(q, target, "203"),
    );
    check(
      (await send("", { messageId: "202", event: "delete" })).kind ===
        "withdrawn",
    );
    check(inbox.candidates(q, target).length === 2);
    fake.message.attachments = [];
    check(
      (await send(cmd, { reviewedRevision: q.revision(issue) })).kind ===
          "accepted" && q.get(issue)?.stage === "queued",
    );
    check(
      q.github.observe({
        issue,
        action: "edited",
        delivery: "edit",
        state: "open",
        assigned: false,
        updatedAt: "2026-12-01T08:00:01Z",
      }),
    );
    check(
      !inbox.candidates(q, target).length &&
        !inbox.completeCandidate(q, target, "204"),
    );
    q.github.confirm(issue, 1, "security");
    check(
      !inbox.candidates(q, target).length &&
        (await send("/status")).kind === "denied",
    );
  }));

Deno.test("スレッド台帳が応答しなくても専用窓口の緊急停止を実行し、AIを待たず世代を終了する", () =>
  scenario(async ({ q, worker, host, options, send }) => {
    options.target = () => {
      throw Error("inventory unavailable");
    };
    check(worker.start()?.issue === issue);
    host.confirm = false;
    check((await send("/pause", room)).kind === "denied");
    check((await send("/emergency", room)).kind === "accepted");
    check(q.mode() === "emergency" && q.get(issue)?.stage === "working");
    host.confirm = true;
    check(worker.recover());
    check(q.get(issue)?.hold === "interrupted");
  }));

Deno.test("本人・ロール・Bot・スレッド・添付・再読取のどれかが不確定なら操作しない", async () => {
  const edits: ((s: ReturnType<typeof setup>) => void)[] = [
    (s) => s.directory.users.clear(),
    (s) => s.fake.beforeMember = () => s.directory.groups.clear(),
    (s) => s.fake.member.roles = [],
    (s) => s.fake.member.user = { id: "99", bot: false },
    (s) => s.fake.message.author = { id: "99" },
    (s) => s.fake.message.webhook_id = "333",
    (s) => s.fake.message.attachments = [{ id: "999" }, { id: "999" }],
    (s) => s.fake.bot.id = "15",
    (s) => s.fake.channel.guild_id = "99",
    (s) => s.fake.channel.parent_id = "99",
    (s) => s.fake.channel.thread_metadata.archived = true,
    (s) => s.fake.channel.thread_metadata.locked = true,
    (s) =>
      s.fake.beforeLatest = () => {
        s.fake.message.edited_timestamp = "2026-12-01T08:00:00Z";
      },
    (s) =>
      s.fake.beforeLatest = () => {
        s.fake.text = "/resume";
      },
    (s) =>
      s.fake.beforeLatest = () => {
        s.options.target = () => null;
      },
    (s) =>
      s.fake.beforeMember = () => {
        s.inbox.delivery.threads.switchOwner(issue, "steward", 1);
      },
    (s) =>
      s.options.request = () =>
        Promise.resolve(new Response(null, { status: 404 })),
  ];
  for (const edit of edits) {
    await scenario(async (s) => {
      edit(s);
      check((await s.send("/pause")).kind !== "accepted");
      check(s.q.mode() === "running");
    });
  }
});

Deno.test("受信時の版を越えて古い再開や優先度を反映せず、処理中の更新と削除も撤回", async () => {
  await scenario(async ({ q, send, fake }) => {
    q.requestMode("paused");
    fake.beforeMember = () => {
      q.requestMode("emergency");
    };
    check(
      (await send("/resume")).kind === "denied" && q.mode() === "emergency",
    );
    q.requestMode("running");
    fake.beforeMember = () => {
      q.rank(issue, 4, "operator", "human");
    };
    check(
      (await send(priority)).kind === "denied" && q.get(issue)?.manual === 4,
    );
  });
  for (const event of ["update", "delete"] as const) {
    await scenario(async ({ q, send, fake, inbox }) => {
      fake.beforeLatest = () =>
        inbox.withdraw({ ...initial, messageId: "201" });
      check((await send("/pause", { messageId: "201" })).kind !== "accepted");
      check((await send("", { messageId: "202", event })).kind === "withdrawn");
      check((await send("/pause", { messageId: "202" })).kind === "duplicate");
      check(q.mode() === "running");
    });
  }
});

Deno.test("受信の期限・中止後は遅い応答を適用せず、次の明示操作を受け付ける", async () => {
  for (const timeout of [true, false]) {
    await scenario(async ({ q, send, options }) => {
      const prior = options.request;
      const controller = new AbortController();
      options.timeoutMs = timeout ? 25 : 2000;
      options.request = () => {
        if (!timeout) controller.abort();
        return new Promise(() => {});
      };
      check(
        (await send("/pause", { messageId: "333" }, controller.signal)).kind ===
          "unconfirmed",
      );
      options.request = prior;
      options.timeoutMs = 3000;
      check((await send("/pause", { messageId: "333" })).kind === "duplicate");
      check(
        q.mode() === "running" &&
          (await send("/pause", { messageId: "334" })).kind === "accepted",
      );
    });
  }
});

Deno.test("同じ新着の同時受信・再起動・担当切替後も一度だけ処理し、履歴を再実行しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  let s = setup(file);
  try {
    const other = setup(file);
    try {
      const attempts = await Promise.all([
        s.send("/pause"),
        other.send("/pause"),
      ]);
      check(attempts.map((r) => r.kind).sort().join() === "accepted,duplicate");
      check(other.q.mode() === "paused");
    } finally {
      other.close();
    }
    s.close();
    s = setup(file);
    check((await s.send("/pause")).kind === "duplicate" && s.fake.calls === 0);
    check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
    check(s.inbox.delivery.threads.switchOwner(issue, "legacy", 2));
    check((await s.send("/resume")).kind === "denied");
    s.options.target = () => ({ ...target, generation: 3 });
    check(
      (await s.send("/pause", { generation: 3, messageId: "101" })).kind ===
        "duplicate",
    );
    check((await s.send("/resume", { generation: 3 })).kind === "accepted");
    check(
      s.q.audits().filter((a) => a.action === "pause" && a.allowed === 1)
        .length === 1,
    );
  } finally {
    s.close();
    Deno.removeSync(file);
  }
});

Deno.test("照合や実行の途中で停止しても未確認の指示を再起動後に再生せず、結果と宛先を区別する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let s = setup(path);
  try {
    const first = { ...initial, messageId: "401" },
      second = { ...initial, messageId: "402" },
      third = { ...initial, messageId: "403" };
    check(s.inbox.claim(first, issue));
    check(s.inbox.claim(second, issue) && s.inbox.begin(second));
    check((await s.send("/status", third)).kind === "status");
    s.close();
    s = setup(path);
    for (const n of [first, second]) {
      check((await s.send("/pause", n)).kind === "duplicate");
      check(s.inbox.outcome(n) === "unconfirmed");
    }
    check(
      s.inbox.outcome(third) === "status" &&
        s.inbox.outcome({ ...third, channelId: "99" }) === undefined,
    );
    check(!s.fake.calls && s.q.mode() === "running");
  } finally {
    s.close();
    Deno.removeSync(path);
  }
});

for (
  const variant of [
    "status",
    "consult",
    "clarify",
    "attachments",
    "edited",
    "removed",
    "revoked",
    "changed",
    "rollback",
  ]
) {
  Deno.test(
    "既存スレッドに元の投稿を参照して一度だけ返信 " + variant,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const file = Deno.makeTempFileSync({ dir: ".test" });
      let s = setup(file);
      const remote = new DiscordFixture();
      const deliver = () =>
        deliverServices(
          s.q,
          {
            discord: {
              store: s.inbox.delivery,
              reviewed: () => target,
              request: (r) => remote.request(r),
              replies: { inbox: s.inbox, inputs: s.options },
            },
          },
          new AbortController().signal,
          "discord",
        );
      try {
        await deliver();
        const before = remote.posts.length;
        s.options.respond = true;
        const n = { messageId: "999" };
        const text = variant === "consult"
          ? "何を確認すればいい？"
          : variant === "clarify"
          ? "private-clarification"
          : variant === "attachments"
          ? "private-caption"
          : "/status";
        if (variant === "attachments") {
          s.fake.message.attachments = [{ id: "411" }, { id: "412" }];
        }
        const result = await s.send(text, n);
        if (variant === "consult") {
          check(result.kind === "status" && result.text.includes("優先度"));
        }
        check(result.kind === "status" || result.kind === "clarify");
        const pending = () =>
          s.q.outbox.pending("discord").filter((o) => o.event === "reply");
        check(
          pending().length === 1 && !pending()[0].payload.includes("private"),
        );
        check((await s.send(text, n)).kind === "duplicate");
        if (variant === "edited") {
          remote.duringChannel = () => {
            s.fake.message.edited_timestamp = "2026-01-01T00:00:00Z";
          };
        }
        if (variant === "removed") await s.send("", { ...n, event: "delete" });
        if (variant === "revoked") s.directory.users.clear();
        if (variant === "changed") s.q.rank(issue, 1, "changed", "human");
        if (variant === "rollback") {
          check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
        }
        remote.loseReply = true;
        await deliver();
        if (
          ["edited", "removed", "revoked", "changed", "rollback"].includes(
            variant,
          )
        ) {
          check(remote.posts.length === before);
          if (variant !== "rollback") check(pending().length === 0);
          return;
        }
        check(remote.posts.length === before + 1 && pending()[0].uncertain);
        const posted = remote.posts.at(-1)!;
        check(
          posted.message_reference?.message_id === "999" &&
            posted.content.includes(result.text),
        );
        check(!JSON.stringify(posted).includes("private"));
        s.close();
        s = setup(file);
        check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
        const row = remote.rows.at(-1)!;
        row.message_reference = { message_id: "998" };
        await deliver();
        check(pending()[0].uncertain);
        row.message_reference = { message_id: "999" };
        await deliver();
        check(!pending().length && remote.posts.length === before + 1);
      } finally {
        s.close();
        Deno.removeSync(file);
      }
    },
  );
}

for (const point of ["before", "after"]) {
  Deno.test(
    "受信確定と返信予約の間の停止から自動復旧、受信コマンドの再実行なし " +
      point,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let s = setup(path);
      const remote = new DiscordFixture(), n = { messageId: "987" };
      const deliver = () =>
        deliverServices(
          s.q,
          {
            discord: {
              store: s.inbox.delivery,
              reviewed: () => target,
              request: (r) => remote.request(r),
              replies: { inbox: s.inbox, inputs: s.options },
            },
          },
          new AbortController().signal,
          "discord",
        );
      try {
        await deliver();
        s.options.respond = true;
        const reserve = s.q.outbox.reserveReply.bind(s.q.outbox);
        s.q.outbox.reserveReply = (...args) => {
          if (point === "after") reserve(...args);
          throw Error("synthetic interruption");
        };
        check((await s.send("/status", n)).kind === "unconfirmed");
        check(s.inbox.outcome({ ...initial, ...n }) === "status");
        check(
          s.q.outbox.pending("discord").length === (point === "after" ? 1 : 0),
        );
        s.close();
        s = setup(path);
        s.options.respond = true;
        s.fake.text = "/status";
        const audit = s.q.audits().length;
        await deliver();
        await deliver();
        check(s.q.audits().length === audit);
        check(
          remote.posts.filter((p) => p.message_reference?.message_id === "987")
            .length === 1,
        );
        check(!s.q.outbox.pending("discord").length);
        check(!s.db.prepare("SELECT 1 FROM discord_reply_queue").get());
      } finally {
        s.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("返信の照合元が一時停止しても予約は残し、復旧後に確認して一度だけ投稿する", () =>
  scenario(async (s) => {
    const remote = new DiscordFixture(), { inbox, options, q } = s;
    options.respond = true;
    const deliver = () =>
      deliverServices(
        q,
        {
          discord: {
            store: inbox.delivery,
            reviewed: () => target,
            request: (r) => remote.request(r),
            replies: { inbox, inputs: options },
          },
        },
        new AbortController().signal,
        "discord",
      );
    await deliver();
    check((await s.send("/status", { messageId: "911" })).kind === "status");
    const source = options.target;
    options.target = () => null;
    await deliver();
    check(q.outbox.pending("discord")[0]?.tries === 0);
    options.target = source;
    const tamper = s.db.prepare(
      "UPDATE discord_incoming SET reply_binding=? WHERE message='911'",
    );
    const binding = s.db.prepare(
      "SELECT reply_binding FROM discord_incoming WHERE message='911'",
    ).get()!.reply_binding;
    tamper.run("a".repeat(64));
    await deliver();
    check(q.outbox.pending("discord")[0]?.tries === 0);
    tamper.run(binding);
    await deliver();
    check(
      remote.posts.filter((p) => p.message_reference?.message_id === "911")
        .length === 1,
    );
  }));
Deno.test("返信予約の障害は同じ案件だけを保留し、後続ページ・他案件・既送信の照合を妨げない", () =>
  scenario(async (s) => {
    const { q, inbox, options } = s;
    const remote = new DiscordFixture();
    const deliver = () =>
      deliverServices(
        q,
        {
          discord: {
            store: inbox.delivery,
            reviewed: () => target,
            request: (req) => remote.request(req),
            replies: { inbox, inputs: options },
          },
        },
        new AbortController().signal,
        "discord",
      );
    remote.loseReply = true;
    await deliver();
    check(
      remote.posts.length === 1 && q.outbox.pending("discord")[0].uncertain,
    );
    options.respond = true;
    const inventory = {
      ...fixture.legacy,
      threads: [...Array.from({ length: 101 }, (_, i) => 3000 + i), 5000].map(
        (issue) => ({
          ...fixture.legacy.threads[1],
          issue,
          thread: "thread-" + issue,
        }),
      ),
    };
    check(
      inbox.delivery.threads.import(inventory, structuredClone(inventory)).ok,
    );
    for (const t of inventory.threads) {
      check(inbox.delivery.threads.switchOwner(t.issue, "legacy", 0));
    }
    const stage = (id: number, job: number) => {
      const n = { ...initial, messageId: String(id) };
      check(inbox.claim(n, job) && inbox.begin(n));
      check(
        inbox.finish(n, "status", [], {
          issue: job,
          payload: JSON.stringify({
            job: { issue: job },
            reply: { messageId: n.messageId },
          }),
        }),
      );
    };
    for (let i = 0; i < 101; i++) stage(2000 + i, 3000 + i);
    stage(4000, 3000);
    stage(4001, 5000);
    const reserve = q.outbox.reserveReply.bind(q.outbox);
    const attempts: string[] = [];
    q.outbox.reserveReply = (job, id, payload) => {
      attempts.push(id);
      if (job !== 5000) throw Error("temporarily offline");
      reserve(job, id, payload);
    };
    await deliver();
    check(
      !q.outbox.pending("discord").some((o) => o.uncertain) &&
        remote.posts.length === 1,
    );
    new DiscordInbox(s.db).flushReplies(q);
    check(attempts.includes("4001") && !attempts.includes("4000"));
    check(inbox.hasStagedReplies());
    q.outbox.reserveReply = reserve;
    for (let i = 0; i < 4; i++) inbox.flushReplies(q);
    check(!inbox.hasStagedReplies());
    const ids = q.outbox.pending("discord").filter((o) => o.issue === 3000).map(
      (o) => JSON.parse(o.payload).reply.messageId,
    );
    check(ids.join() === "2000,4000");
  }));

Deno.test("指示の実行と切り戻しを別接続で排他し、停止後は照合まで担当を維持", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let s = setup(path);
  const peer = new DatabaseSync(path);
  try {
    const other = new DiscordInbox(peer), threads = other.delivery.threads;
    const stale = { ...initial, messageId: "405" };
    check(s.inbox.claim(stale, issue));
    check(s.inbox.claim(initial, issue) && s.inbox.begin(initial));
    check(!threads.switchOwner(issue, "steward", 1));
    s.close();
    s = setup(path);
    check(!threads.switchOwner(issue, "steward", 1));
    check(s.inbox.outcome(initial) === "unconfirmed");
    check(!s.inbox.begin(initial));
    check(other.finish(initial, "unconfirmed"));
    check(threads.switchOwner(issue, "steward", 1));
    check(!s.inbox.begin(stale));
    check(threads.switchOwner(issue, "legacy", 2));
    check(!s.inbox.begin(stale));
    check(!s.inbox.claim(initial, issue));
  } finally {
    peer.close();
    s.close();
    Deno.removeSync(path);
  }
});

Deno.test("受入06 無応答の担当を専用窓口から停止し、再起動と配信照合を経て既存スレッドへ一度だけ返信", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" }),
    host = new MockGVisor(),
    remote = new DiscordFixture();
  let s = setup(path, host);
  const cancel = new AbortController(),
    prompt = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    cancel.abort();
    prompt.resolve();
    finish.resolve();
  }, 4000);
  const deliver = () =>
    deliverServices(
      s.q,
      {
        discord: {
          store: s.inbox.delivery,
          reviewed: () => target,
          request: (req) => remote.request(req),
          replies: { inbox: s.inbox, inputs: s.options },
        },
      },
      cancel.signal,
      "discord",
    );
  const stopCommand = { ...room, messageId: "510" };
  let opens = 0, stops = 0;
  let pipe!: ReadableStreamDefaultController<Uint8Array>;
  try {
    await deliver();
    check(remote.posts.length === 1);
    const job = s.worker.start()!;
    const result = s.worker.runACP(
      job,
      "implement",
      () => {
        opens++;
        return {
          output: new ReadableStream<Uint8Array>({
            start(controller) {
              pipe = controller;
            },
          }),
          input: new WritableStream<Uint8Array>({
            write(bytes) {
              const { id, method } = JSON.parse(
                new TextDecoder().decode(bytes),
              );
              if (method === "session/prompt") {
                prompt.resolve();
                return;
              }
              const result = method === "initialize"
                ? { protocolVersion: 1 }
                : { sessionId: "fixture-session" };
              pipe.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n",
                ),
              );
            },
          }),
          stop: async () => {
            stops++;
            await finish.promise;
            pipe.close();
          },
        };
      },
      "/work",
      { report: "fixture", criteria: "fixture", diff: "", evidence: "" },
      cancel.signal,
      true,
    ).then(() => "unexpected", (error: Error) => error.name);
    await prompt.promise;
    check(!cancel.signal.aborted);
    remote.loseReply = true;
    await deliver();
    check(
      s.q.outbox.pending("discord").some((o) =>
        o.uncertain && o.event === "claimed"
      ),
    );
    host.confirm = false;
    check((await s.send("/emergency", stopCommand)).kind === "accepted");
    check(
      await result === "AbortError" && opens === 1 && stops === 1 &&
        !cancel.signal.aborted,
    );
    check(s.q.occupied() && s.q.mode() === "emergency" && !s.worker.start());
    const count = remote.calls.length;
    await deliver();
    check(remote.calls.length === count);
    finish.resolve();
    s.close();
    s = setup(path, host);
    check((await s.send("/emergency", stopCommand)).kind === "duplicate");
    check(!s.worker.recover() && s.q.occupied() && !s.worker.start());
    host.confirm = true;
    check(
      s.worker.recover() && !s.q.occupied() &&
        s.q.get(issue)?.hold === "interrupted",
    );
    check((await s.send("/resume", { messageId: "511" })).kind === "accepted");
    check(!s.worker.start() && s.q.get(issue)?.attempt === 1);
    remote.loseReply = false;
    remote.hideRecent = true;
    await deliver();
    check(
      remote.calls.length > count &&
        remote.calls.slice(count).every((r) => r.method === "GET"),
    );
    check(
      s.q.outbox.pending("discord").some((o) =>
        o.uncertain && o.event === "claimed"
      ),
    );
    remote.hideRecent = false;
    await deliver();
    await deliver();
    check(!s.q.outbox.pending("discord").length);
    s.options.respond = true;
    check((await s.send("/status", { messageId: "512" })).kind === "status");
    await deliver();
    check((await s.send("/status", { messageId: "512" })).kind === "duplicate");
    await deliver();
    check(
      remote.rows.filter((r) => r.message_reference?.message_id === "512")
        .length === 1,
    );
    check(
      remote.rows.filter((r) => r.content.includes("作業を開始しました"))
        .length === 1,
    );
    check(
      remote.rows.length === 4 &&
        remote.rows.every((r) => r.channel_id === target.threadId),
    );
    check(remote.rows[2].content.includes("緊急停止しました"));
    check(
      remote.rows[3].content.includes(
        "保留。添付 2 件、未処理の依頼 1 件、未処理の返信 2 件。",
      ),
    );
    check(
      s.q.audits().filter((a) => a.action === "emergency" && a.allowed === 1)
        .length === 1,
    );
    const inherited = s.inbox.delivery.threads.get(issue);
    check(
      inherited?.reports.length === 2 && inherited.requests.filter((r) =>
            r.state === "pending"
          ).length === 1 &&
        inherited.replies.filter((r) => r.state === "pending").length === 2,
    );
    check(opens === 1 && stops === 1 && !cancel.signal.aborted);
  } finally {
    clearTimeout(timer);
    cancel.abort();
    finish.resolve();
    s.close();
    Deno.removeSync(path);
  }
});

Deno.test("Discordの相談はGitHub受領前と人間の終了を区別し、案件版が同じでも古い返信を撤回", () =>
  scenario(async ({ q, inbox, options, send }) => {
    const service = new MockServices();
    options.respond = true;
    try {
      check(
        q.resolve(issue, q.revision(issue), {
          kind: "duplicate",
          identical: true,
          tracker: 55,
        }, "ja"),
      );
      for (const stage of ["クローズ", "再開"]) {
        const revision = q.revision(issue);
        const status = await send("何を確認すればいい？");
        check(
          status.kind === "status" &&
            status.text.includes(stage + "受領待ち") &&
            status.text.includes("配信状況"),
        );
        const reply = q.outbox.pending("discord").filter((o) =>
          o.event === "reply"
        ).at(-1)!;
        const stale = () =>
          replySuperseded(q, reply, { inbox, inputs: options });
        check(!stale());
        await q.outbox.drainRoutes(
          () => ({
            apply: (k, o) => Promise.resolve(service.apply(k, o)),
            lookup: (k, o) => Promise.resolve(service.lookup(k, o)),
          }),
          false,
          "github",
        );
        check(q.revision(issue) === revision && stale());
        if (stage === "クローズ") check(q.reopen(issue, "recurrence", "again"));
      }
      check(q.observeHumanState(issue, "closed", 1));
      const status = await send("何を確認すればいい？");
      check(
        status.kind === "status" &&
          status.text.includes("担当者がクローズ済み") &&
          status.text.includes("自動では再開しません"),
      );
    } finally {
      service.close();
    }
  }));
function stallDirectory(options: DiscordInputs) {
  const directory = options.directory;
  options.timeoutMs = 25;
  options.directory = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    return directory();
  };
  return () => {
    options.timeoutMs = 3000;
    options.directory = directory;
  };
}
Deno.test("同期の権限照合が期限を過ぎた指示は適用せず、新しい指示だけを受け付ける", () =>
  scenario(async ({ q, options, send }) => {
    const restore = stallDirectory(options);
    check((await send("/pause")).kind === "unconfirmed");
    check(q.mode() === "running");
    restore();
    check((await send("/pause", { messageId: "101" })).kind === "duplicate");
    check((await send("/pause")).kind === "accepted");
    check(q.mode() === "paused");
  }));
Deno.test("同期の権限照合が期限を過ぎた返信は投稿も撤回もせず次の照合で一度だけ投稿", () =>
  scenario(async ({ q, options, send, inbox }) => {
    const remote = new DiscordFixture();
    options.respond = true;
    const deliver = () =>
      deliverServices(
        q,
        {
          discord: {
            store: inbox.delivery,
            reviewed: () => target,
            request: (req) => remote.request(req),
            replies: { inbox, inputs: options },
          },
        },
        new AbortController().signal,
        "discord",
      );
    await deliver();
    check((await send("/status")).kind === "status");
    const restore = stallDirectory(options);
    const replies = () =>
      remote.posts.filter((p) => p.message_reference?.message_id === "101");
    for (let i = 0; i < 3; i++) await deliver();
    check(replies().length === 0);
    check(
      q.outbox.pending("discord").some((o) =>
        o.event === "reply" && o.tries === 0 && !o.uncertain
      ),
    );
    restore();
    await deliver();
    await deliver();
    check(replies().length === 1);
  }));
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
class TestSocket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  receive(data: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) }),
    );
  }
}
function connected(s: ReturnType<typeof setup>) {
  const socket = new TestSocket(), g = gateway(s);
  const results: string[] = [];
  let now = 0;
  let timer: { at: number; fire: () => void } | undefined;
  const connection = attachDiscordSocket(socket, g, {
    heartbeatMs: 100,
    readyTimeoutMs: 200,
    observe: (kind) => results.push(kind),
  }, {
    now: () => now,
    jitter: () => 0.25,
    schedule(fire, delay) {
      if (timer) throw Error("Duplicate heartbeat");
      timer = { at: now + delay, fire };
      return () => {
        timer = undefined;
      };
    },
  });
  const advance = (time: number, fire = true) => {
    now = time;
    if (fire && timer && timer.at <= now) timer.fire();
  };
  return { socket, results, g, connection, advance, pending: () => !!timer };
}

Deno.test("Gateway は READY 前後で最新番号を通知し、追加要求でも応答期限を延ばさず、遅い ACK を拒否", () =>
  scenario(async (s) => {
    const { socket, results, advance, pending, g } = connected(s);
    advance(24);
    check(socket.sent.length === 0);
    advance(25);
    check(socket.sent[0] === '{"op":1,"d":null}');
    socket.receive({ op: 11, d: null });
    socket.receive(ready);
    await Promise.resolve();
    check(results[0] === "ready");
    socket.receive(frame(2, "IGNORED"));
    advance(125);
    check(socket.sent[1] === '{"op":1,"d":2}');
    advance(220);
    socket.receive({ op: 1, d: null });
    check(socket.sent[2] === socket.sent[1]);
    advance(225, false);
    socket.receive({ op: 11, d: null });
    socket.receive(frame(3));
    check(
      g.signal.aborted && !pending() && socket.readyState === 3 &&
        s.fake.calls === 0,
    );
    check(results.at(-1) === "disconnected");
  }));

Deno.test("Gateway の READY 期限切れ、再接続要求、通信異常、世代終了で旧接続を再使用しない", () =>
  scenario(async (s) => {
    for (
      const reason of [
        "timeout",
        "reconnect",
        "invalid",
        "error",
        "stop",
        "resume",
        "malformed",
      ]
    ) {
      const { socket, advance, pending, results, g } = connected(s);
      if (reason === "timeout") advance(201);
      else {
        socket.receive(ready);
        await Promise.resolve();
        if (reason === "error") socket.dispatchEvent(new Event("error"));
        if (reason === "stop") g.close();
        if (reason === "resume") socket.receive(frame(2, "RESUMED"));
        if (reason === "reconnect") socket.receive({ op: 7 });
        if (reason === "invalid") socket.receive({ op: 9 });
        if (reason === "malformed") {
          socket.dispatchEvent(new MessageEvent("message", { data: "{" }));
        }
      }
      socket.receive(frame(3));
      check(g.signal.aborted && !pending() && socket.readyState === 3);
      check(results.filter((k) => k === "disconnected").length === 1);
      let rejected = false;
      try {
        attachDiscordSocket(socket, gateway(s), {
          heartbeatMs: 20,
          readyTimeoutMs: 20,
          observe: () => {},
        });
      } catch {
        rejected = true;
      }
      check(rejected);
    }
    check(s.fake.calls === 0);
  }));

Deno.test("Gateway 応答消失で照合中の指示を中断し、復旧後も同じ投稿を実行しない", () =>
  scenario(async (s) => {
    const { socket, advance, g } = connected(s);
    const original = s.options.request;
    const waiting = Promise.withResolvers<Response>();
    s.options.request = () => waiting.promise;
    s.fake.text = "/pause";
    socket.receive(ready);
    socket.receive(frame(2));
    advance(25);
    advance(125);
    check(g.signal.aborted);
    waiting.resolve(new Response(null, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(s.inbox.outcome(initial) === "unconfirmed");
    s.options.request = original;
    const next = gateway(s);
    await next.dispatch("live", ready);
    check((await next.dispatch("live", frame(2))).kind === "duplicate");
    check(s.q.mode() === "running");
    next.close();
  }));

Deno.test("新着の接続・Bot・世代・本人を確認し、履歴・再開・本文の指示を権限に使わない", () =>
  scenario(async (s) => {
    for (
      const invalid of [
        frame(1),
        frame(1, "READY", { user: { id: "12", bot: true } }),
        frame(1, "RESUMED"),
      ]
    ) {
      const g = gateway(s);
      check((await g.dispatch("live", invalid)).kind === "disconnected");
      check((await g.dispatch("live", ready)).kind === "disconnected");
    }
    const stale = gateway(s, 0);
    await stale.dispatch("live", ready);
    check((await stale.dispatch("live", frame(2))).kind === "denied");
    const g = gateway(s);
    check((await g.dispatch("live", ready)).kind === "ready");
    for (const source of ["history", "replay"] as const) {
      check((await g.dispatch(source, frame(2))).kind === "ignored");
    }
    let n = 1;
    for (
      const patch of [
        { guild_id: "9" },
        { channel_id: "43" },
        { webhook_id: "2" },
        { edited_timestamp: "time" },
        { author: { id: "55", bot: true } },
        { author: { id: "55", system: true } },
        { id: 100 },
      ]
    ) {
      check(
        (await g.dispatch("live", frame(++n, undefined, patch))).kind ===
          "ignored",
      );
    }
    check(s.fake.calls === 0);
    s.fake.text = "状況を教えて";
    check((await g.dispatch("live", frame(++n))).kind === "status");
    check(s.q.mode() === "running");
    check((await g.dispatch("live", frame(++n))).kind === "duplicate");
    s.fake.text = "人間に引き継いで";
    check(
      (await g.dispatch(
        "live",
        frame(++n, undefined, {
          id: "101",
          reviewedRevision: s.q.revision(issue),
        }),
      )).kind === "clarify",
    );
    check(
      (await g.dispatch("live", frame(++n, "RESUMED"))).kind === "disconnected",
    );
  }));
Deno.test("編集・一括削除で新着処理を取り下げ、切断中の照合を適用しない", () =>
  scenario(async (s) => {
    const g = gateway(s);
    await g.dispatch("live", ready);
    s.fake.text = "/pause";
    const pending = g.dispatch("live", frame(2));
    check(
      (await g.dispatch("live", frame(3, "MESSAGE_UPDATE"))).kind ===
        "withdrawn",
    );
    await pending;
    check(s.inbox.outcome(initial) === "withdrawn" && s.q.mode() === "running");
    check(
      (await g.dispatch(
        "live",
        frame(4, "MESSAGE_DELETE_BULK", { ids: ["101", "102"] }),
      )).kind === "withdrawn",
    );
    for (const id of ["101", "102"]) {
      check(s.inbox.outcome({ ...initial, messageId: id }) === "withdrawn");
    }
    const late = g.dispatch("live", frame(5, undefined, { id: "103" }));
    g.close();
    check((await late).kind === "unconfirmed" && s.q.mode() === "running");
  }));
Deno.test("先行するスレッドの無応答を待たず新着の専用窓口から緊急停止", () =>
  scenario(async (s) => {
    const g = gateway(s);
    await g.dispatch("live", ready);
    const send = s.options.request, delay = Promise.withResolvers<Response>();
    s.options.request = (req) =>
      req.url.endsWith("/channels/44") ? delay.promise : send(req);
    s.fake.text = "/emergency";
    const slow = g.dispatch("live", frame(2));
    try {
      check(
        (await g.dispatch(
          "live",
          frame(3, undefined, { channel_id: room.channelId, id: "101" }),
        )).kind === "accepted",
      );
      check(s.q.mode() === "emergency");
    } finally {
      g.close();
      delay.resolve(new Response(null, { status: 503 }));
      await slow;
    }
  }));
for (
  const variant of [
    "current",
    "off",
    "stale",
    "other",
    "edited",
    "during",
    "missing",
    "wrongThread",
    "deletedPost",
    "revoked",
    "lost",
    "reinvestigate",
  ]
) {
  Deno.test(
    "状況返信の原本・受領・本人・案件版を確認してから新着操作に使用 " + variant,
    () =>
      scenario(async (s) => {
        const g = gateway(s), remote = new DiscordFixture();
        if (variant === "reinvestigate") {
          const job = s.q.claim()!;
          s.q.release(job, "checkpoint", { stage: "qa", sha: sample.sha });
          s.q.expect(issue, sample.sha, sample.run);
        }
        const deliver = () =>
          deliverServices(
            s.q,
            {
              discord: {
                store: s.inbox.delivery,
                reviewed: () => target,
                request: (r) => remote.request(r),
                replies: { inbox: s.inbox, inputs: s.options },
              },
            },
            new AbortController().signal,
            "discord",
          );
        await deliver();
        s.options.respond = true;
        s.options.confirmStatusReplies = variant !== "off";
        s.fake.text = "/status";
        await g.dispatch("live", ready);
        check(
          (await g.dispatch("live", frame(2, undefined, { id: "700" })))
            .kind === "status",
        );
        remote.loseReply = variant === "lost";
        await deliver();
        const post = remote.rows.at(-1)!;
        check(post.message_reference?.message_id === "700");
        s.fake.text = variant === "reinvestigate"
          ? "この件を再調査して"
          : "人間に引き継いで";
        s.fake.reads = 0;
        s.fake.message.type = 19;
        s.fake.message.message_reference = {
          message_id: post.id,
          channel_id: variant === "wrongThread" ? "33" : "44",
        };
        s.fake.message.referenced_message = {
          ...post,
          edited_timestamp: null,
          attachments: [],
        };
        if (variant === "other") {
          const user = { id: "56", bot: false };
          s.directory.users.set("56", grants);
          s.fake.member.user = user;
          s.fake.message.author = user;
          const request = s.options.request;
          s.options.request = (req) =>
            request(
              new Request(req.url.replace("/members/56", "/members/55"), req),
            );
        }
        if (variant === "deletedPost") {
          check(
            (await g.dispatch(
              "live",
              frame(3, "MESSAGE_DELETE", { id: post.id }),
            )).kind === "withdrawn",
          );
        }
        if (variant === "stale") s.q.rank(issue, 1, "changed", "human");
        if (variant === "missing") s.fake.message.referenced_message = null;
        if (variant === "edited") {
          s.fake.message.referenced_message = {
            ...post,
            edited_timestamp: null,
            attachments: [],
            content: "other",
          };
        }
        if (variant === "during") {
          s.fake.beforeLatest = () => s.fake.message.referenced_message = null;
        }
        if (variant === "revoked") s.directory.groups.clear();
        const result = await g.dispatch(
          "live",
          frame(variant === "deletedPost" ? 4 : 3, undefined, {
            id: "701",
            type: 19,
            author: { id: variant === "other" ? "56" : "55" },
          }),
        );
        if (variant === "current" || variant === "reinvestigate") {
          check(result.kind === "accepted");
          check(
            variant === "current"
              ? s.q.get(issue)?.hold === "handoff"
              : s.q.get(issue)?.stage === "queued",
          );
        } else {
          check(result.kind === (variant === "revoked" ? "denied" : "clarify"));
          check(!s.q.get(issue)?.hold);
        }
      }),
  );
}
Deno.test("通常の確認枠が満杯でも停止と削除は処理し、溢れた指示は再実行しない", () =>
  scenario(async (s) => {
    const g = gateway(s);
    await g.dispatch("live", ready);
    const send = s.options.request, delay = Promise.withResolvers<Response>();
    s.options.request = (req) =>
      req.url.endsWith("/channels/44") ? delay.promise : send(req);
    s.fake.text = "/emergency";
    const pending = Array.from(
      { length: 8 },
      (_, i) =>
        g.dispatch("live", frame(i + 2, undefined, { id: String(800 + i) })),
    );
    try {
      check(
        (await g.dispatch("live", frame(10, undefined, { id: "900" }))).kind ===
          "unconfirmed",
      );
      check(
        s.inbox.outcome({ ...initial, messageId: "900" }) === "unconfirmed",
      );
      check(
        (await g.dispatch("live", frame(11, "MESSAGE_DELETE", { id: "800" })))
          .kind === "withdrawn",
      );
      check(
        (await g.dispatch(
          "live",
          frame(12, undefined, { channel_id: room.channelId, id: "901" }),
        )).kind === "accepted",
      );
      check(s.q.mode() === "emergency");
    } finally {
      delay.resolve(new Response(null, { status: 503 }));
      await Promise.all(pending);
    }
    check(
      (await g.dispatch("live", frame(13, undefined, { id: "900" }))).kind ===
        "duplicate",
    );
    check((await g.dispatch("live", frame(12))).kind === "disconnected");
  }));
for (const permitted of [true, false]) {
  Deno.test(
    "操作結果の保存直後に停止。受信記録だけ復元し再実行せず担当交代 " +
      permitted,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let s = setup(path);
      try {
        if (!permitted) s.fake.member.roles = [];
        s.inbox.finish = () => false;
        check((await s.send("/pause", initial)).kind === "unconfirmed");
        check(s.q.mode() === (permitted ? "paused" : "running"));
        const audits = s.q.audits().length;
        check(!s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
        s.close();
        s = setup(path);
        const wrong = new Queue();
        try {
          check(s.inbox.recoverDecisions(wrong).held === 1);
        } finally {
          wrong.close();
        }
        s.db.exec("UPDATE discord_incoming SET generation=9");
        check(s.inbox.recoverDecisions(s.q).held === 1);
        s.db.exec("UPDATE discord_incoming SET generation=1");
        const saved = s.inbox.recoverDecisions(s.q);
        check(
          saved.held === 0 && saved.accepted === Number(permitted) &&
            saved.denied === Number(!permitted),
        );
        check(s.inbox.outcome(initial) === (permitted ? "accepted" : "denied"));
        check((await s.send("/emergency", initial)).kind === "duplicate");
        check(
          s.q.audits().length === audits &&
            s.q.mode() === (permitted ? "paused" : "running"),
        );
        const repeat = s.inbox.recoverDecisions(s.q);
        check(!repeat.accepted && !repeat.denied && !repeat.held);
        check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
      } finally {
        s.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("操作受領が保存できなければ監査・モード・消費記録を同時に取り消す", () =>
  scenario(async (s) => {
    // In-memory fixtures have separate inbox and queue databases.
    const original = s.q.audit.bind(s.q);
    s.q.audit = (...args) => {
      original(...args);
      return -1;
    };
    const before = s.q.audits().length;
    check((await s.send("/pause", initial)).kind === "unconfirmed");
    check(s.q.mode() === "running" && s.q.audits().length === before);
    check(s.q.requestMode("paused", initial.messageId));
    check((await s.send("/emergency", initial)).kind === "duplicate");
  }));
Deno.test("緊急停止直後にホストから応答を得られなくても受領と削除未確認を区別", () =>
  scenario(async (s) => {
    check(s.worker.start()?.issue === issue);
    s.worker.interrupt = () => {
      throw Error("fixture interrupted");
    };
    const n = { ...initial, ...room };
    check((await s.send("/emergency", n)).kind === "unconfirmed");
    check(
      s.q.mode() === "emergency" && s.inbox.outcome(n) === "accepted" &&
        !!s.q.workingJob(),
    );
    check((await s.send("/resume", n)).kind === "duplicate");
  }));
for (
  const event of ["MESSAGE_UPDATE", "MESSAGE_DELETE", "MESSAGE_DELETE_BULK"]
) {
  Deno.test(
    "緊急窓口の照合中に取り下げた投稿の枠を直ちに解放 " + event,
    () =>
      scenario(async (s) => {
        const g = gateway(s);
        await g.dispatch("live", ready);
        const send = s.options.request,
          delay = Promise.withResolvers<Response>();
        const started = Promise.withResolvers<void>();
        const lookups: AbortSignal[] = [];
        s.options.request = (req) => {
          if (!req.url.endsWith("/channels/77")) return send(req);
          lookups.push(req.signal);
          if (lookups.length === 2) started.resolve();
          return delay.promise;
        };
        s.fake.text = "/emergency";
        const create = (seq: number, id: string) =>
          g.dispatch(
            "live",
            frame(seq, undefined, { channel_id: room.channelId, id }),
          );
        const first = create(2, "701"), second = create(3, "702");
        try {
          await started.promise;
          const withdrawn = g.dispatch(
            "live",
            frame(4, event, {
              channel_id: room.channelId,
              id: "701",
              ids: ["701", "702"],
            }),
          );
          check(
            lookups.filter((s) => s.aborted).length ===
              (event === "MESSAGE_DELETE_BULK" ? 2 : 1),
          );
          s.options.request = send;
          const fresh = create(5, "703");
          check((await fresh).kind === "accepted");
          check((await withdrawn).kind === "withdrawn");
          check(s.q.mode() === "emergency");
          check(
            s.inbox.outcome({ ...initial, ...room, messageId: "701" }) ===
              "withdrawn",
          );
          check((await first).kind === "unconfirmed");
        } finally {
          g.close();
          delay.resolve(new Response(null, { status: 503 }));
          await Promise.all([first, second]);
        }
      }),
  );
}
for (const text of ["/status", "何を確認すればいい？", "この件を再調査して"]) {
  Deno.test(
    "照会結果の保存に失敗しても再起動後に操作中のまま残さず切り戻せる " + text,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let s = setup(path);
      try {
        s.options.respond = true;
        s.inbox.finish = () => false;
        check((await s.send(text, initial)).kind === "unconfirmed");
        s.close();
        s = setup(path);
        check(s.inbox.outcome(initial) === "unconfirmed");
        check(!s.inbox.hasStagedReplies());
        check((await s.send("/pause", initial)).kind === "duplicate");
        check(s.q.mode() === "running");
        check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
      } finally {
        s.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("回答保存直前に切り戻して再移管されたら旧世代の返信を登録しない", () =>
  scenario(async (s) => {
    const threads = s.inbox.delivery.threads;
    const finish = s.inbox.finish.bind(s.inbox);
    let switched = false;
    s.inbox.finish = (...args) => {
      switched = threads.switchOwner(issue, "steward", 1) &&
        threads.switchOwner(issue, "legacy", 2);
      return finish(...args);
    };
    s.options.respond = true;
    check((await s.send("/status", initial)).kind === "unconfirmed");
    check(switched);
    check(!s.inbox.hasStagedReplies());
    check(s.inbox.outcome(initial) === "unconfirmed");
  }));
Deno.test("権限のない再調査や引き継ぎは案件版がなくても拒否の監査を一度だけ残す", () =>
  scenario(async (s) => {
    s.fake.member.roles = [];
    for (
      const [messageId, text, action] of [[
        "881",
        "この件を再調査して",
        "reinvestigate",
      ], ["882", "人間に引き継いで", "handoff"]]
    ) {
      check((await s.send(text, { messageId })).kind === "denied");
      check((await s.send(text, { messageId })).kind === "duplicate");
      check(
        s.q.audits().filter((a) => a.action === action && a.allowed === 0)
          .length === 1,
      );
      check(s.inbox.outcome({ ...initial, messageId }) === "denied");
    }
    check(s.q.get(issue)?.stage === "queued");
  }));

Deno.test("返信予約の直前に別接続で元投稿が撤回されたら投稿せず再起動でも再送しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let s = setup(path);
  const peer = new DatabaseSync(path), remote = new DiscordFixture();
  const deliver = () =>
    deliverServices(
      s.q,
      {
        discord: {
          store: s.inbox.delivery,
          reviewed: () => target,
          request: (r) => remote.request(r),
          replies: { inbox: s.inbox, inputs: s.options },
        },
      },
      new AbortController().signal,
      "discord",
    );
  try {
    await deliver();
    const before = remote.posts.length;
    s.options.respond = true;
    check((await s.send("/status", { messageId: "991" })).kind === "status");
    const other = new DiscordInbox(peer);
    const store = s.inbox.delivery, begin = store.begin.bind(store);
    let changed = false;
    store.begin = (...args) => {
      other.withdraw({ ...initial, messageId: "991" });
      changed = true;
      return begin(...args);
    };
    await deliver();
    check(changed && remote.posts.length === before);
    check(
      s.q.outbox.pending("discord").find((op) => op.event === "reply")
        ?.tries === 0,
    );
    s.close();
    s = setup(path);
    s.options.respond = true;
    await deliver();
    check(
      remote.posts.length === before &&
        !s.q.outbox.pending("discord").some((op) => op.event === "reply"),
    );
  } finally {
    peer.close();
    s.close();
    Deno.removeSync(path);
  }
});

for (const ref of ["reply-2", "request-1"]) {
  Deno.test(
    "Discord 送信予約の直前に別接続で完了した継承分を未処理として投稿しない " +
      ref,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let s = setup(path);
      const peer = new DatabaseSync(path);
      const remote = new DiscordFixture();
      const deliver = () =>
        deliverServices(
          s.q,
          {
            discord: {
              store: s.inbox.delivery,
              reviewed: () => target,
              request: (r) => remote.request(r),
              replies: { inbox: s.inbox, inputs: s.options },
            },
          },
          new AbortController().signal,
          "discord",
        );
      try {
        await deliver();
        const before = remote.posts.length;
        s.options.respond = true;
        check(
          (await s.send("/status", { messageId: "991" })).kind === "status",
        );
        const other = new DiscordInbox(peer);
        const store = s.inbox.delivery;
        const begin = store.begin.bind(store);
        let completed = false;
        store.begin = (...args) => {
          completed = other.delivery.threads.complete(issue, "steward", 1, ref);
          return begin(...args);
        };
        await deliver();
        check(completed);
        check(
          s.q.outbox.pending("discord").find((op) => op.event === "reply")
            ?.tries === 0,
        );
        check(remote.posts.length === before);
        check(
          peer.prepare("SELECT 1 FROM discord_posts WHERE receipt IS NULL")
            .get() === undefined,
        );
        s.close();
        s = setup(path);
        s.options.respond = true;
        await deliver();
        check(remote.posts.length === before);
        check(
          !s.q.outbox.pending("discord").some((op) => op.event === "reply"),
        );
        const next = await s.send("/status", { messageId: "992" });
        check(
          next.kind === "status" &&
            next.text.includes(
              ref === "reply-2" ? "未処理の返信 1 件" : "未処理の依頼 0 件",
            ),
        );
        await deliver();
        await deliver();
        check(
          remote.posts.length === before + 1 &&
            remote.posts.at(-1)?.message_reference?.message_id === "992",
        );
      } finally {
        peer.close();
        s.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("終了後の追記が先着したら古い状況返信を撤回し、削除後も開閉確認を案内する", () =>
  scenario(async ({ q, inbox, options, send }) => {
    const updatedAt = "2026-12-01T10:00:00Z";
    const later = "2026-12-01T10:00:01Z";
    const state = {
      issue,
      assigned: false,
      state: "open",
      updatedAt,
      author: "User",
    } as const;
    check(q.github.observe({ ...state, action: "edited", delivery: "track" }));
    check(
      q.github.confirm(
        issue,
        q.github.get(issue)!.revision,
        "normal",
        state,
      ) === "queued",
    );
    options.respond = true;
    const revision = q.revision(issue);
    const first = await send("/status");
    check(first.kind === "status" && first.text.includes("着手待ち"));
    const op = q.outbox.pending("discord").find((op) => op.event === "reply")!;
    const notice = {
      issue,
      comment: 142,
      reporter: 22,
      created: later,
      updated: later,
      seen: later,
      delivery: "early",
      action: "created",
      eligible: true,
    } as const;
    check(q.github.followups.observe(notice, true, later));
    check(
      q.revision(issue) === revision &&
        replySuperseded(q, op, { inbox, inputs: options }),
    );
    check(
      q.github.followups.observe(
        { ...notice, delivery: "remove", action: "deleted", eligible: false },
        true,
        later,
      ),
    );
    const held = await send("何を確認すればいい？");
    check(
      held.kind === "status" && held.text.includes("開閉の確認待ち") &&
        held.text.includes("GitHub の履歴") && !held.text.includes("着手待ち"),
    );
    const fresh = { ...state, updatedAt: "2026-12-01T10:00:02Z" };
    check(
      q.github.observe({
        ...fresh,
        action: "reopened",
        delivery: "later-open",
      }),
    );
    check(
      q.github.confirm(
        issue,
        q.github.get(issue)!.revision,
        "normal",
        fresh,
      ) === "queued",
    );
    const resumed = await send("/status");
    check(resumed.kind === "status" && resumed.text.includes("着手待ち"));
  }));

Deno.test("初投稿前でも照合済みの相談の宛先を保持し、再起動や再移管で別スレッドに送らない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let s = setup(path);
  try {
    s.fake.member.roles = [];
    check((await s.send("/status")).kind === "denied");
    check(!s.db.prepare("SELECT 1 FROM discord_routes").get());
    s.fake.member.roles = ["66"];
    check((await s.send("/status")).kind === "status");
    check(!s.db.prepare("SELECT 1 FROM discord_posts").get());
    s.close();
    s = setup(path);
    const other = { ...target, threadId: "99" };
    check(!s.inbox.matches(other));
    check(!s.inbox.matches({ ...target, accountId: "99" }));
    check(!s.inbox.matches({ ...target, channelId: "99" }));
    check(!s.inbox.matches({ ...target, guildId: "99" }));
    check(s.inbox.matches(target));
    check(s.inbox.delivery.threads.switchOwner(issue, "steward", 1));
    check(s.inbox.delivery.threads.switchOwner(issue, "legacy", 2));
    check(
      !s.inbox.delivery.begin({
        key: "test",
        serial: 1,
        target: { ...other, generation: 3 },
        fingerprint: "test",
      }),
    );
    check(s.inbox.matches({ ...target, generation: 3 }));
    check(!s.db.prepare("SELECT 1 FROM discord_posts").get());
    s.options.target = () => ({ ...other, generation: 3 });
    check(
      (await s.send("/pause", {
        messageId: "999",
        channelId: "99",
        generation: 3,
      })).kind === "denied",
    );
    check(!s.fake.calls && s.q.mode() === "running");
  } finally {
    s.close();
    Deno.removeSync(path);
  }
});

Deno.test("初回受信の確認中に別接続が異なる宛先を確定したら操作も返信も残さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const s = setup(path), db = new DatabaseSync(path);
  try {
    const peer = new DiscordInbox(db);
    const bind = s.inbox.delivery.bindIncoming.bind(s.inbox.delivery);
    s.inbox.delivery.bindIncoming = (t) => {
      check(peer.delivery.bindIncoming({ ...t, threadId: "99" }));
      return bind(t);
    };
    check((await s.send("/pause")).kind === "unconfirmed");
    check(
      s.q.mode() === "running" && peer.matches({ ...target, threadId: "99" }),
    );
    check(!s.inbox.matches(target));
    check(!s.db.prepare("SELECT 1 FROM discord_attempts").get());
    check(!s.db.prepare("SELECT 1 FROM discord_reply_queue").get());
  } finally {
    db.close();
    s.close();
    Deno.removeSync(path);
  }
});
