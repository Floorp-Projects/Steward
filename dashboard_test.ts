import { deferOpening } from "./testing/manual_intake.ts";
import { handoffSummaries } from "./dashboard_handoffs.ts";
import { DiscordInbox } from "./discord_inbox.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };
import { exerciseHistory } from "./dashboard_scale.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { dashboardApi } from "./dashboard.ts";
import { control, type Principal, snapshot } from "./controls.ts";
import { opened } from "./demo.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + ", got " + a);
}
const origin = "https://dashboard.example";
const admin: Principal = {
  id: "google/operator",
  grants: ["view", "pause", "resume", "priority", "emergency"],
};
const request = (body?: string, revision?: number) => {
  const headers = new Headers({ origin, "Content-Type": "text/plain" });
  if (revision !== undefined) {
    headers.set("X-Steward-Revision", String(revision));
  }
  return new Request(origin + "/api", {
    method: body ? "POST" : "GET",
    headers,
    body,
  });
};

Deno.test("管理APIは画面表示後の権限変更と操作競合を区別し、古い画面でも緊急停止できる", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  let user: Principal | null = null;
  const api = dashboardApi({ origin, queue: q, worker, identify: () => user });
  try {
    q.receive(opened(1));
    eq((await api(request())).status, 401);
    user = { ...admin, grants: ["pause"] };
    eq((await api(request("/pause", 0))).status, 403);
    eq(q.audits().at(-1)?.allowed, 0);
    eq(q.audits().at(-1)?.action, "pause");
    eq(q.audits().at(-1)?.reason, "forbidden");
    user = admin;
    const data = await (await api(request())).json();
    eq(data.demo, false);
    eq((await api(request("/pause"))).status, 428);
    eq((await api(request("/pause", data.modeRevision))).status, 200);
    const paused = q.modeRevision();
    const discord = { ...admin, id: "discord/operator" };
    eq(control(q, worker, discord, { action: "resume" }, "a"), true);
    eq(control(q, worker, discord, { action: "pause" }, "b"), true);
    eq((await api(request("/resume", paused))).status, 409);
    eq(q.audits().at(-1)?.reason, "stale");
    eq(q.mode(), "paused");
    user = { ...admin, grants: ["view"] };
    eq((await api(request("/resume", q.modeRevision()))).status, 403);
    eq(q.audits().at(-1)?.reason, "forbidden");
    eq(q.audits().at(-1)?.allowed, 0);
    user = admin;
    eq((await api(request("/resume", q.modeRevision()))).status, 200);
    worker.start();
    eq((await api(request("/emergency", paused))).status, 200);
    eq(q.mode(), "emergency");
    eq(q.get(1)?.hold, "interrupted");
    eq((await api(request("/resume", paused))).status, 409);
    eq((await api(request("x".repeat(257)))).status, 413);
  } finally {
    q.close();
  }
});

Deno.test("管理画面の版、優先度の変更履歴と非表示案件の作業枠を同時に取得", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  const api = dashboardApi({ origin, queue: q, worker, identify: () => admin });
  try {
    const issue = 746123;
    q.receive(opened(issue));
    const revision = q.revision(issue);
    const priority = (n: number) =>
      api(request("/priority #" + issue + " " + n, revision));
    eq((await priority(0)).status, 200);
    eq((await priority(4)).status, 409);
    eq(q.get(issue)?.manual, 0);
    const data = await (await api(request())).json();
    eq(data.audit[0].change.issue, issue);
    eq(data.audit[0].change.from, 3);
    eq(data.audit[0].change.to, 0);
    eq(data.audit[1].allowed, false);
    eq(data.audit[1].reason, "stale");
    eq(data.audit[0].source, "dashboard");
    eq(data.audit[0].reason, "applied");
    worker.start();
    q.github.observe({
      issue,
      delivery: "x",
      action: "edited",
      updatedAt: "2026-12-01T12:00:00Z",
      assigned: false,
      state: "open",
    });
    const active = q.workingJob()!;
    const plan = q.stopPlan(active)!;
    q.noteRetirementWait(active, plan, "receipt");
    const pending = snapshot(q, admin);
    eq(JSON.stringify(pending).includes("retirementWait"), false);
    eq(pending.occupied, true);
    eq(pending.jobs.length, 0);
    eq(JSON.stringify(pending).includes(String(issue)), false);
    eq(q.github.confirm(issue, 1, "security"), "security");
    eq(JSON.stringify(snapshot(q, admin)).includes(admin.id), false);
    eq(worker.recover(), true);
    eq(snapshot(q, admin).occupied, false);
  } finally {
    q.close();
  }
});

Deno.test("監査書込に失敗した操作は順位・通知・操作 ID を一括で戻す", () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const before = q.revision(1), count = q.outbox.pending().length;
    const audit = q.audit.bind(q);
    q.audit = () => {
      throw Error("audit unavailable");
    };
    const change = () =>
      control(
        q,
        worker,
        admin,
        { action: "priority", issue: 1, priority: 0 },
        "one-message",
      );
    let failed = false;
    try {
      change();
    } catch {
      failed = true;
    }
    eq(failed, true);
    eq(q.get(1)?.manual, null);
    eq(q.revision(1), before);
    eq(q.outbox.pending().length, count);
    q.audit = audit;
    eq(change(), true);
    eq(JSON.parse(String(q.audits()[0].after)).priority, 0);
    eq(q.get(1)?.manual, 0);
  } finally {
    q.close();
  }
});

Deno.test("別の接続は監査保存までは古い状態だけを読み、環境の停止時には緊急フラグと監査の両方を読める", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    other = new Queue(path),
    worker = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const audit = q.audit.bind(q);
    const observations: (string | number | null | undefined)[] = [];
    q.audit = (...args) => {
      observations.push(other.get(1)?.manual, other.mode());
      return audit(...args);
    };
    eq(
      control(q, worker, admin, { action: "priority", issue: 1, priority: 0 }),
      true,
    );
    eq(other.get(1)?.manual, 0);
    worker.start();
    const interrupt = worker.interrupt.bind(worker);
    worker.interrupt = () => {
      observations.push(other.mode(), other.audits().length);
      return interrupt();
    };
    eq(control(q, worker, admin, { action: "emergency" }), true);
    eq(
      JSON.stringify(observations),
      JSON.stringify([null, "running", 0, "running", "emergency", 2]),
    );
  } finally {
    q.close();
    other.close();
    Deno.removeSync(path);
  }
});

Deno.test("運転中と着手順を上に表示し、履歴のページ間で新着が増えても再表示や機密漏れがない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  const api = dashboardApi({ origin, queue: q, worker, identify: () => admin });
  const read = async (before?: number) => {
    const r = request();
    if (before) r.headers.set("X-Steward-History-Before", String(before));
    return await (await api(r)).json();
  };
  try {
    q.receive(opened(1), true);
    q.receive(opened(2));
    q.receive(opened(3));
    q.receive(opened(4));
    q.receive(opened(5), false, "hidden", "security");
    worker.start();
    for (let i = 0; i < 50; i++) {
      control(q, worker, admin, {
        action: "priority",
        issue: 4,
        priority: i % 2,
      });
    }
    const first = await read();
    eq(first.jobs.map((j: { issue: number }) => j.issue).join(), "2,4,3,1");
    eq(first.history.length, 25);
    eq(first.audit.length, 25);
    eq(first.historyNext, first.history[0].id);
    q.receive(opened(6));
    const second = await read(first.historyNext);
    eq(second.history.length, 25);
    eq(second.history.at(-1).id < first.history[0].id, true);
    const last = await read(second.historyNext);
    eq(last.historyNext, null);
    eq(last.history.length, 5);
    eq(
      last.history.some((entry: { issue: number }) => entry.issue === 5),
      false,
    );
    eq(last.metrics.newIssues.open, 4);
    const older = request();
    older.headers.set("X-Steward-Audit-Before", first.auditNext);
    const audit = await (await api(older)).json();
    eq(audit.audit.length, 25);
    eq(audit.auditNext, null);
    eq(audit.audit.at(-1).id < first.audit[0].id, true);
    const invalid = request();
    invalid.headers.set("X-Steward-Audit-Before", "-1");
    eq((await api(invalid)).status, 400);
  } finally {
    q.close();
  }
});

Deno.test("監査理由を既存DBで移行し、同じ操作の再送・停止中・権限不足を区別して再起動後も本人IDを非表示", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const legacy = new DatabaseSync(file);
  legacy.exec(
    `CREATE TABLE audit(id INTEGER PRIMARY KEY,actor TEXT,action TEXT,before TEXT,after TEXT,allowed INTEGER,ts TEXT DEFAULT CURRENT_TIMESTAMP);
  INSERT INTO audit(actor,action,allowed) VALUES('discord/private-old','pause',0);`,
  );
  legacy.close();
  let q = new Queue(file);
  try {
    const p = { ...admin, id: "discord/private-actor" };
    q.receive(opened(1));
    q.claim();
    eq(control(q, "supervised", p, { action: "emergency" }, "1"), true);
    eq(control(q, "supervised", p, { action: "emergency" }, "1"), false);
    eq(control(q, "supervised", p, { action: "pause" }, "2"), false);
    eq(control(q, "supervised", p, { action: "resume" }, "3"), false);
    eq(
      control(
        q,
        "supervised",
        { ...p, grants: ["view"] },
        { action: "resume" },
        "4",
      ),
      false,
    );
    q.close();
    q = new Queue(file);
    const { audit } = snapshot(q, admin);
    eq(
      audit.map((r) => r.reason).join(),
      ",applied,duplicate,emergency,stopping,forbidden",
    );
    eq(audit.every((r) => r.source === "discord"), true);
    eq(JSON.stringify(audit).includes("private"), false);
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("全期間の集計はページ境界に依存せず、履歴は直前の25件を順番通り保持", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    for (let i = 0; i < 55; i++) q.rank(1, i % 2, "synthetic", "human");
    const history = snapshot(q, admin).history;
    eq(history.length, 56);
    for (const n of [0, 1, 24, 25, 26, 49, 50, 51, 55]) {
      const page = snapshot(q, admin, undefined, {
        historyBefore: history[n].id,
      });
      const ids = history.slice(0, n).slice(-25).map((h) => h.id);
      eq(page.history.map((h) => h.id).join(), ids.join());
      eq(page.historyNext, n > 25 ? ids[0] : null);
    }
  } finally {
    q.close();
  }
  exerciseHistory(100000);
});
Deno.test("Discord 引継ぎは可視案件と本人のスレッド権限を毎回照合し、内容や別名を返さない", async () => {
  const q = new Queue(), db = new DatabaseSync(":memory:");
  const threads = new DiscordInbox(db).delivery.threads;
  const { legacy, candidate } = fixture;
  const [one, two] = legacy.threads;
  let user: Principal = admin, allowed = true, wrong = false;
  const seen: number[] = [];
  const api = dashboardApi({
    origin,
    queue: q,
    worker: "supervised",
    identify: () => user,
    handoffs: {
      database: db,
      visibleThread(actor, issue) {
        seen.push(issue);
        if (!allowed || actor !== admin.id) return;
        const row = legacy.threads.find((t) => t.issue === issue)!;
        return {
          account: legacy.account,
          channel: row.channel,
          thread: wrong ? "thread-999" : row.thread,
        };
      },
    },
  });
  async function jobs() {
    const response = await api(request());
    eq(response.status, 200);
    const text = await response.text();
    for (
      const ref of [
        "bot-1",
        "channel-1",
        "thread-1",
        "request-1",
        "reply-1",
        "report-1",
      ]
    ) eq(text.includes(ref), false);
    return JSON.parse(text).jobs;
  }
  try {
    eq(threads.importInventory(legacy, candidate).ok, true);
    q.receive(opened(one.issue));
    q.receive(opened(two.issue));
    eq((await jobs())[0].handoff, undefined);
    eq(seen.length, 0);
    user = { ...admin, grants: ["view", "decision"] };
    const initial = await jobs();
    eq(initial[0].handoff.owner, "legacy");
    eq(initial[0].handoff.generation, 0);
    eq(initial[0].handoff.requests, 1);
    eq(initial[0].handoff.replies, 2);
    eq(initial[0].handoff.reports, 2);
    eq(initial[1].handoff.replies, 0);
    eq(threads.complete(one.issue, "legacy", 0, "reply-2"), true);
    eq(threads.switchOwner(one.issue, "legacy", 0), true);
    const updated = (await jobs())[0].handoff;
    eq(updated.owner, "steward");
    eq(updated.generation, 1);
    eq(updated.replies, 1);
    wrong = true;
    eq((await jobs())[0].handoff, null);
    wrong = false;
    allowed = false;
    eq((await jobs())[0].handoff, undefined);
    allowed = true;
    q.github.observe({
      issue: two.issue,
      action: "edited",
      state: "open",
      assigned: false,
      updatedAt: "2026-12-12T05:00:00Z",
      delivery: "private",
    });
    seen.length = 0;
    eq((await jobs()).length, 1);
    eq(seen.join(","), String(one.issue));
    db.exec("DELETE FROM inherited WHERE ref='reply-3'");
    eq((await jobs())[0].handoff, null);
  } finally {
    db.close();
    q.close();
  }
});
Deno.test("配信の排他処理中も管理画面は緊急停止を受理し、未確定の担当を表示しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(), writer = new DatabaseSync(path);
  const { legacy, candidate } = fixture;
  const first = legacy.threads[0];
  const threads = new DiscordInbox(writer).delivery.threads;
  eq(threads.importInventory(legacy, candidate).ok, true);
  const reader = new DatabaseSync(path, { readOnly: true });
  reader.exec("PRAGMA busy_timeout=5000");
  const api = dashboardApi({
    origin,
    queue: q,
    worker: "supervised",
    identify: () => ({ ...admin, grants: ["view", "emergency", "decision"] }),
    handoffs: {
      database: reader,
      visibleThread: () => ({
        account: legacy.account,
        thread: first.thread,
        channel: first.channel,
      }),
    },
  });
  try {
    q.receive(opened(first.issue));
    const before = await (await api(request())).json();
    eq(before.jobs[0].handoff.owner, "legacy");
    writer.exec("BEGIN EXCLUSIVE");
    eq(threads.switchOwner(first.issue, "legacy", 0), true);
    const started = performance.now();
    const res = await api(request("/emergency", q.modeRevision()));
    eq(res.status, 200);
    eq(q.mode(), "emergency");
    eq((await res.json()).jobs[0].handoff, null);
    eq(performance.now() - started < 2000, true);
    eq(reader.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
    writer.exec("ROLLBACK");
    eq((await (await api(request())).json()).jobs[0].handoff.owner, "legacy");
    reader.exec("BEGIN");
    eq((await (await api(request())).json()).jobs[0].handoff, null);
    eq(reader.isTransaction, true);
    reader.exec("ROLLBACK");
    writer.exec(
      "DROP TRIGGER record_handoff; DROP TABLE handoff_registrations",
    );
    eq((await (await api(request())).json()).jobs[0].handoff, null);
  } finally {
    writer.close();
    reader.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("引継ぎ集計の照会準備数は案件数に依存せず、次回の集計には完了と権限の変更を反映", () => {
  class Tracked extends DatabaseSync {
    prepared = 0;
    override prepare(sql: string) {
      this.prepared++;
      return super.prepare(sql);
    }
  }
  const db = new Tracked(":memory:");
  try {
    const store = new DiscordInbox(db).delivery.threads;
    const threads = Array.from(
      { length: 64 },
      (_, i) => ({
        issue: i + 1,
        channel: "channel-1",
        thread: "thread-" + (i + 1),
        owner: "legacy",
        reports: ["report-" + (i + 1)],
        requests: [],
        replies: [{ id: "reply-" + (i + 1), state: "pending" }],
      }),
    );
    const inventory = { ...fixture.legacy, threads };
    eq(store.import(inventory, structuredClone(inventory)).ok, true);
    let revoked = 0;
    const source = {
      database: db,
      visibleThread: (_: string, issue: number) =>
        issue === revoked ? undefined : {
          account: inventory.account,
          channel: "channel-1",
          thread: "thread-" + issue,
        },
    };
    db.prepared = 0;
    eq(
      handoffSummaries(source, "operator", threads.slice(0, 1)).get(1)?.replies,
      1,
    );
    const single = db.prepared;
    db.prepared = 0;
    const all = handoffSummaries(source, "operator", threads);
    eq(db.prepared, single);
    eq(all.size, threads.length);
    for (const row of all.values()) eq(row?.replies, 1);
    revoked = 1;
    eq(store.complete(2, "legacy", 0, "reply-2"), true);
    const after = handoffSummaries(source, "operator", threads);
    eq(after.has(1), false);
    eq(after.get(2)?.replies, 0);
    eq(after.get(3)?.replies, 1);
  } finally {
    db.close();
  }
});
Deno.test("手動分類の待ち件数は判断担当のみに表示し、編集後も最新の確認完了まで維持する", async () => {
  const q = new Queue();
  try {
    let user: Principal = admin;
    const api = dashboardApi({
      origin,
      queue: q,
      worker: "supervised",
      identify: () => user,
    });
    const read = async () => {
      const result = await api(request());
      eq(result.status, 200);
      const data = await result.json();
      for (const field of ["fixture-classifier", "manual-920817", "920817"]) {
        eq(JSON.stringify(data).includes(field), false);
      }
      return data.manualIntake;
    };
    const notice = deferOpening(q, 920817);
    eq(await read(), undefined);
    user = { ...admin, grants: ["view", "decision"] };
    eq(await read(), 1);
    q.github.observe({ ...notice, delivery: "edit", action: "edited" });
    eq(q.github.list()[0].manualReview, true);
    eq(q.github.confirm(notice.issue, 1, "security"), "stale");
    eq(await read(), 1);
    deferOpening(q, 920818);
    eq(await read(), 2);
    eq(q.github.confirm(notice.issue, 2, "security"), "security");
    eq(await read(), 1);
    eq(q.github.confirm(920818, 1, "security"), "security");
    eq(await read(), 0);
    user = admin;
    eq(await read(), undefined);
  } finally {
    q.close();
  }
});
