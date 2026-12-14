import { Queue, REPO } from "./queue.ts";
import { deliverServices } from "./service_delivery.ts";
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
    q,
    approvals,
    writes,
    events,
    saved,
    lose: false,
    missing: false,
    refuse: false,
    wrongOwner: false,
    state: "open",
    at: first,
    assigned: false,
    onRead: () => {},
    restart() {
      this.q.close();
      this.q = new Queue(file);
    },
    pending() {
      return this.q.outbox.pending().filter((o) => o.target === "github");
    },
    async approve() {
      const [op] = this.pending();
      const review = {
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
    pass() {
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
            created_at: this.at,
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
        github: {
          botId: bot.id,
          transitions: {
            writer: w,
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
    const close = await s.approve();
    eq(close.body.includes("#55"), true);
    s.lose = true;
    await s.pass();
    eq(s.writes.length, 1);
    eq(s.pending()[0].uncertain, true);
    s.restart();
    s.missing = true;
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
    eq(s.q.reopen(1, "new-report", "internal"), true);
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
