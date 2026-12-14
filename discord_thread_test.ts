import { opened } from "./demo.ts";
import { type DiscordMessage, discordThread } from "./discord_thread.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { MockServices } from "./outbox.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const { legacy, candidate } = fixture;
const [first, second] = legacy.threads;
const context = {
  account: legacy.account,
  issue: first.issue,
  channel: first.channel,
  thread: first.thread,
  generation: 1,
};
const all = ["view", "priority", "pause", "resume", "emergency"] as const;
type Grants = readonly (typeof all)[number][];
const directory = {
  users: new Map<string, Grants>([["admin", all], ["viewer", ["view"]]]),
  groups: new Map<string, Grants>([["ops", all], ["read", ["view"]]]),
};

function scenario(
  run: (
    ask: (
      text: string,
      changes?: Partial<DiscordMessage>,
    ) => ReturnType<typeof discordThread>,
    q: Queue,
    m: MockServices,
  ) => void,
) {
  const q = new Queue(), m = new MockServices();
  const worker = new Worker(q, new MockGVisor());
  try {
    eq(m.threads.import(legacy, candidate).ok, true);
    eq(m.switchOwner(first.issue, "legacy", 0), true);
    q.receive(opened(first.issue));
    q.receive(opened(second.issue), false, "restricted", "security");
    let id = 0;
    run(
      (text, changes) =>
        discordThread(q, worker, m.threads, directory, {
          source: "live",
          messageId: String(++id),
          id: "admin",
          roles: ["ops"],
          context,
          text,
          ...changes,
        }),
      q,
      m,
    );
    eq(m.effects().length, 0);
    eq(m.receipts().length, 0);
  } finally {
    m.close();
    q.close();
  }
}

Deno.test("スレッドの状況は現在の段階と件数に限り、確認だけで返信を消費しない", () => {
  scenario((ask, q, m) => {
    const pending = q.outbox.pending().length;
    const result = ask("状況を教えて", { id: "viewer" });
    if (result.kind !== "status") throw Error(result.kind);
    eq(
      result.text,
      "着手待ち。添付 2 件、未処理の依頼 1 件、未処理の返信 2 件。",
    );
    eq(ask("この件の状況は？").kind, "status");
    eq(q.outbox.pending().length, pending);
    eq(m.threads.complete(first.issue, "steward", 1, "reply-2"), true);
    eq(m.threads.complete(first.issue, "steward", 1, "request-1"), true);
    q.claim();
    const updated = ask("/status");
    if (updated.kind !== "status") throw Error(updated.kind);
    eq(
      updated.text,
      "作業中。添付 2 件、未処理の依頼 0 件、未処理の返信 1 件。",
    );
  });
});

Deno.test("優先度はスレッドの Issue と ID・ロールの両方を照合し、曖昧な依頼は確認に戻す", () => {
  scenario((ask, q) => {
    const priority = "優先度 #" + first.issue + " 1";
    eq(ask("この件を優先して").kind, "clarify");
    eq(ask("停止して").kind, "clarify");
    eq(ask("/priority #" + second.issue + " 0").kind, "denied");
    eq(ask(priority, { id: "unknown" }).kind, "denied");
    eq(ask(priority, { id: "viewer" }).kind, "denied");
    eq(ask(priority, { roles: ["read"] }).kind, "denied");
    eq(q.mode(), "running");
    eq(q.get(first.issue)?.manual, null);
    eq(q.get(second.issue)?.manual, null);
    eq(ask(priority).kind, "accepted");
    eq(q.get(first.issue)?.manual, 1);
    const last = q.audits().at(-1)!;
    eq(last.actor, "discord/admin");
    eq(last.action, "priority");
    eq(last.allowed, 1);
    eq(ask("/pause").kind, "accepted");
    eq(q.mode(), "paused");
    eq(ask("/resume").kind, "accepted");
    eq(q.mode(), "running");
  });
});

Deno.test("別スレッド・機密・旧担当・同じ担当に戻った後の旧世代からは操作できない", () => {
  scenario((ask, q, m) => {
    eq(m.switchOwner(second.issue, "legacy", 0), true);
    for (
      const patch of [
        { account: "bot-2" },
        { thread: second.thread },
        { channel: "channel-2" },
        { issue: second.issue },
        { issue: second.issue, thread: second.thread },
        { issue: 900003 },
        { generation: 0 },
      ]
    ) {
      const changes = { context: { ...context, ...patch } };
      eq(ask("/status", changes).kind, "denied");
      eq(ask("/pause", changes).kind, "denied");
    }
    eq(m.switchOwner(first.issue, "steward", 1), true);
    eq(
      ask("/status", { context: { ...context, generation: 2 } }).kind,
      "denied",
    );
    eq(m.switchOwner(first.issue, "legacy", 2), true);
    eq(ask("/priority #" + first.issue + " 0").kind, "denied");
    eq(q.get(first.issue)?.manual, null);
    eq(q.mode(), "running");
    eq(
      ask("/status", { context: { ...context, generation: 3 } }).kind,
      "status",
    );
  });
});

Deno.test("過去の返信は実行せず、新着の緊急停止はスレッド外からも共通認可・監査を通す", () => {
  scenario((ask, q) => {
    eq(ask("/pause", { source: "history" }).kind, "denied");
    eq(ask("/emergency", { source: "history" }).kind, "denied");
    eq(ask("/emergency", { context: undefined, roles: [] }).kind, "denied");
    eq(q.mode(), "running");
    eq(ask("/emergency", { context: undefined }).kind, "accepted");
    eq(q.mode(), "emergency");
    eq(q.audits().at(-1)?.action, "emergency");
    eq(q.audits().at(-1)?.allowed, 1);
  });
});

Deno.test("同一の新着指示は再起動や担当の往復後に再実行せず、緊急停止を古い再開で解除しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const m = new MockServices(), host = new MockGVisor();
  let q = new Queue(path);
  const send = (messageId: string, text: string, generation = 1) =>
    discordThread(q, new Worker(q, host), m.threads, directory, {
      id: "admin",
      messageId,
      source: "live",
      text,
      roles: ["ops"],
      context: { ...context, generation },
    }).kind;
  try {
    eq(m.threads.import(legacy, candidate).ok, true);
    eq(m.switchOwner(first.issue, "legacy", 0), true);
    q.receive(opened(first.issue));
    const rank = "/priority #" + first.issue + " 2";
    eq(send("", rank), "denied");
    eq(send("10", rank), "accepted");
    eq(send("11", "/pause"), "accepted");
    eq(send("12", "/resume"), "accepted");
    eq(send("13", "/emergency"), "accepted");
    const before = q.outbox.pending().length;
    q.close();
    q = new Queue(path);
    eq(send("12", "/resume"), "denied");
    eq(q.mode(), "emergency");
    eq(send("14", "/resume"), "accepted");
    eq(send("13", "/emergency"), "denied");
    eq(q.mode(), "running");
    eq(send("10", rank), "denied");
    eq(m.switchOwner(first.issue, "steward", 1), true);
    eq(m.switchOwner(first.issue, "legacy", 2), true);
    eq(send("10", rank, 3), "denied");
    eq(q.outbox.pending().length, before);
    eq(q.history().filter((h) => h.event === "priority").length, 1);
    eq(send("15", rank, 3), "accepted");
    eq(q.history().filter((h) => h.event === "priority").length, 2);
  } finally {
    q.close();
    m.close();
    Deno.removeSync(path);
  }
});

Deno.test("停止予定の案件は環境の終了確認中として知らせる", () => {
  scenario((ask, q) => {
    const job = q.claim()!;
    q.prepareStop(job, "finish", { stage: "blocked", reason: "hold" });
    const status = ask("/status");
    if (status.kind !== "status") throw Error(status.kind);
    eq(status.text.startsWith("終了確認中"), true);
    q.release(job, "finish", { stage: "blocked", reason: "hold" });
    const ready = ask("/status");
    if (ready.kind !== "status") throw Error(ready.kind);
    eq(ready.text.startsWith("保留"), true);
  });
});
