import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import { opened, sample } from "./demo.ts";
import { MockServices } from "./outbox.ts";
import { connect, defaults, MockGVisor, Worker } from "./worker.ts";
import { assess, type Plan, type Report, schedule } from "./actions.ts";
import { control, discord, google, parse, snapshot } from "./controls.ts";
import { webhook } from "./github.ts";
import { demoServer } from "./server.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + " got " + a);
}
function disk(name: string, test: (path: string) => void) {
  Deno.test(name, () => {
    Deno.mkdirSync(".test", { recursive: true });
    const dir = Deno.makeTempDirSync({ dir: ".test" });
    try {
      test(dir + "/queue.sqlite");
    } finally {
      Deno.removeSync(dir, { recursive: true });
    }
  });
}
disk("受付途中の予約失敗で配信IDと案件もロールバック", (path) => {
  const q = new Queue(path), db = new DatabaseSync(path);
  db.exec(
    "CREATE TRIGGER reject BEFORE INSERT ON operations WHEN NEW.target='discord' BEGIN SELECT RAISE(ABORT,'test'); END;",
  );
  let failed = false;
  try {
    q.receive(opened(1), false, "d1");
  } catch {
    failed = true;
  }
  eq(failed, true);
  eq(q.list().length, 0);
  eq(q.outbox.pending().length, 0);
  db.exec("DROP TRIGGER reject");
  db.close();
  eq(q.receive(opened(1), false, "d1"), true);
  eq(q.receive(opened(2), false, "d1"), false);
  q.close();
});
for (const target of ["jira", "discord", "confluence"] as const) {
  disk(target + " の作成直後に応答消失、両DBを再起動", (path) => {
    let q = new Queue(path), m = new MockServices(path + "-remote");
    q.receive(opened(5), false, "a");
    m.loseReply = target;
    q.outbox.drain(m);
    eq(q.outbox.pending().length, 1);
    q.close();
    m.close();
    q = new Queue(path);
    m = new MockServices(path + "-remote");
    eq(q.receive(opened(5), false, "a"), false);
    eq(q.receive(opened(5), false, "b"), false);
    q.outbox.drain(m);
    q.outbox.drain(m);
    eq(q.outbox.pending().length, 0);
    eq(m.objects().length, 3);
    eq(m.receipts().length, 3);
    q.close();
    m.close();
  });
}
disk("回答待ち、上限、条件変化、優先度と停止の永続化", (path) => {
  let q = new Queue(path, 2);
  q.receive(opened(1));
  q.receive(opened(2), true);
  q.rank(1, 1, "urgent", "human");
  q.release(q.claim()!, "saved", { stage: "reporter", reason: "version" });
  q.setMode("paused");
  q.close();
  q = new Queue(path, 2);
  eq(q.claim(), null);
  eq(q.rank(1, 4, "update", "agent"), false);
  q.setMode("running");
  eq(q.claim()?.issue, 2);
  q.release(q.get(2)!, "old", { stage: "blocked", reason: "waiting" });
  eq(q.answer(1, "comment1"), true);
  for (let i = 0; i < 2; i++) {
    q.release(q.claim()!, "ref" + i, {
      stage: "failed",
      reason: "timeout" + i,
    });
  }
  q.close();
  q = new Queue(path, 2);
  eq(q.claim(), null);
  eq(q.get(1)?.hold, "limit");
  eq(q.get(1)?.checkpoint, "ref1");
  eq(q.resume(1, "comment1", "same"), false);
  eq(q.resume(1, "fix", "environment restored"), true);
  eq(q.claim()?.failures, 0);
  q.close();
});
disk("停止未確認なら再配布しない。復旧後は空の環境", (path) => {
  let q = new Queue(path);
  const host = new MockGVisor();
  let w = new Worker(q, host);
  q.receive(opened(1));
  q.receive(opened(2));
  const a = w.start()!;
  host.active!.files.set("x", "a");
  for (const k of Object.keys(defaults)) {
    eq(host.permits({ ...defaults, [k]: Infinity }), false);
  }
  eq(host.permits(defaults, true), false);
  host.confirm = false;
  eq(w.stop(a, "branch", { stage: "qa", sha: sample.sha }), false);
  q.close();
  q = new Queue(path);
  w = new Worker(q, host);
  eq(w.recover(), false);
  eq(w.start(), null);
  host.confirm = true;
  eq(w.recover(), true);
  eq(w.start()?.issue, 2);
  eq(host.active!.files.size, 0);
  eq(q.get(1)?.checkpoint, "branch");
  q.close();
});
disk("役割ごとのACP情報、喪失したセッションだけを保存参照から復元", (path) => {
  let q = new Queue(path);
  q.receive(opened(1));
  const j = q.claim()!;
  const seen: Record<string, string>[] = [];
  const acp = {
    resume: () => false,
    create: (_: string, c: Record<string, string>) => {
      seen.push(c);
      return "s" + seen.length;
    },
  };
  const input = { report: "r", criteria: "c", diff: "d", evidence: "e" };
  connect(q, j, "implement", acp, input);
  connect(q, j, "verify", acp, input);
  eq(seen[0].evidence, undefined);
  eq(seen[1].evidence, "e");
  q.saveSession(j, "implement", "s1", "patch-a");
  q.close();
  q = new Queue(path);
  eq(connect(q, j, "verify", { ...acp, resume: () => true }, input), "s2");
  connect(q, j, "implement", acp, input);
  eq(seen[2].ref, "patch-a");
  eq(q.sessions().length, 2);
  q.close();
});
const identity = { sha: sample.sha, runId: 100, attempt: 2 };
const p: Plan = {
  ...identity,
  enabled: true,
  required: ["build"],
  cases: [{ os: "windows", name: "tabs" }],
  excluded: { linux: "Windows only", macos: "Windows only" },
  version: "12",
  build: "123",
};
const digest = "sha256:" + "b".repeat(64);
const r: Report = {
  ...identity,
  repo: REPO,
  mode: "enforce",
  checks: [{ name: "build", status: "passed", sha: sample.sha }],
  artifacts: [{
    ...identity,
    ...p.cases[0],
    id: 7,
    digest,
    actualDigest: digest,
    version: p.version,
    build: p.build,
    status: "passed",
  }],
  regression: true,
  resolved: true,
  independent: true,
  clear: true,
};
function qa(plan = p) {
  const q = new Queue();
  q.receive(opened(1));
  q.release(q.claim()!, "branch", { stage: "qa", sha: p.sha });
  schedule(q, 1, plan);
  return q;
}
Deno.test("未導入、OS不足、証跡不一致、自己判定は検証保留", () => {
  for (
    const plan of [{ ...p, enabled: false }, { ...p, excluded: {} }, {
      ...p,
      required: [],
    }]
  ) {
    const q = qa(plan);
    eq(assess(q, 1, r), "qa");
    q.close();
  }
  const q = qa();
  eq(schedule(q, 1, { ...p, attempt: 1 }), false);
  eq(assess(q, 1, { ...r, attempt: 1 }), "ignored");
  for (
    const patch of [
      { actualDigest: "x" },
      { id: 0 },
      { version: "1" },
      { build: "2" },
      { attempt: 1 },
      { name: "other" },
    ]
  ) {
    const state = assess(q, 1, {
      ...r,
      artifacts: [{ ...r.artifacts[0], ...patch }],
    });
    eq(state === "qa" || state === "ignored", true);
    eq(q.get(1)?.stage, "qa");
  }
  eq(assess(q, 1, { ...r, independent: false }), "qa");
  eq(
    assess(q, 1, {
      ...r,
      mode: "shadow",
      checks: [{ ...r.checks[0], status: "failed" }],
    }),
    "queued",
  );
  eq(assess(q, 1, r), "ignored");
  q.close();
});
Deno.test("正式QA、人間のマージ確認、Close、再発を追跡", () => {
  const q = qa(), m = new MockServices();
  // Observe publication before merge, and closure before reporting recurrence.
  q.outbox.drain(m);
  const events = () =>
    m.effects().filter((e) => e.ref === "github/1").map((e) => e.event).join();
  eq(events(), "qa");
  eq(q.finish(1, p.sha), false);
  eq(assess(q, 1, r), "review");
  eq(q.finish(1, "wrong"), false);
  eq(q.finish(1, p.sha), true);
  q.outbox.drain(m);
  eq(events(), "qa,closed");
  eq(q.reopen(1, "regression1", "recurred"), true);
  eq(q.get(1)?.stage, "queued");
  q.note(1, "tabs", "hypothesis", "page/1", "bot", "cause");
  q.note(1, "tabs", "approved", "page/2", "owner", "decision");
  eq(q.knowledge("tabs").length, 2);
  q.outbox.drain(m);
  eq(m.receipts().filter((x) => x.ref === "github/1").length, 3);
  eq(events(), "qa,closed,reopened");
  eq(m.objects().length, 6);
  eq(m.objects().filter((o) => o.ref === "confluence/1").length, 1);
  m.close();
  q.close();
});
Deno.test("署名付き受付、機密と担当済みの隔離、本文を保存しない", async () => {
  const q = new Queue();
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const h = new Headers({ "x-github-event": "issues" });
  for (const i of [1, 2, 3]) {
    const e = opened(i);
    const raw = new TextEncoder().encode(
      JSON.stringify({
        ...e,
        issue: { ...e.issue, assignees: i === 2 ? [{}] : [], body: "PRIVATE" },
      }),
    );
    h.set("x-github-delivery", "d" + i);
    eq(await webhook(q, key, raw, h, "normal"), false);
    h.set(
      "x-hub-signature-256",
      "sha256=" +
        new Uint8Array(await crypto.subtle.sign("HMAC", key, raw)).toHex(),
    );
    eq(await webhook(q, key, raw, h, i === 1 ? "security" : "normal"), true);
  }
  eq(q.claim()?.issue, 3);
  eq(q.outbox.pending().some((o) => o.issue === 1), false);
  eq(JSON.stringify(q.outbox.pending()).includes("PRIVATE"), false);
  eq(snapshot(q, { id: "viewer", grants: ["view"] }).jobs.length, 2);
  q.close();
});
Deno.test("旧スレッドへの切替、切り戻し、配信上限と復旧", () => {
  const q = new Queue(), m = new MockServices();
  m.importThread(1, "abc", "attachment", "request");
  q.receive(opened(1));
  for (let i = 0; i < 5; i++) q.outbox.drain(m);
  const op = q.outbox.pending()[0];
  eq(op.tries, 3);
  eq(m.switchOwner(1, "legacy"), true);
  eq(m.switchOwner(1, "legacy"), false);
  q.outbox.retry(op.id);
  q.outbox.drain(m);
  eq(m.receipts().some((o) => o.ref === "discord/thread/abc"), true);
  m.switchOwner(1, "steward");
  q.claim();
  q.outbox.drain(m);
  eq(q.outbox.pending().length, 1);
  m.close();
  q.close();
});
Deno.test("所属と操作別権限、緊急停止中の復帰拒否、監査", () => {
  const q = new Queue(), host = new MockGVisor(), w = new Worker(q, host);
  const c = {
    iss: "https://accounts.google.com",
    aud: "client",
    hd: "floorp.app",
    email_verified: true,
    sub: "1",
    exp: Date.now() / 1000 + 60,
  };
  eq(google({ ...c, hd: "other" }, "client", new Map()), null);
  const viewer = google(c, "client", new Map())!;
  const groups = new Map([[
    "ops",
    ["emergency", "resume", "decision"] as const,
  ]]);
  const admin = discord(
    "42",
    ["ops"],
    new Map([["42", ["emergency", "resume", "decision"]]]),
    groups,
  )!;
  eq(
    discord("42", [], new Map([["42", ["emergency"]]]), groups)?.grants.length,
    0,
  );
  eq(parse("止める？"), null);
  q.receive(opened(1));
  w.start();
  host.confirm = false;
  eq(control(q, w, viewer, parse("/emergency")!), false);
  eq(q.mode(), "running");
  eq(control(q, w, admin, parse("/emergency")!), true);
  eq(q.mode(), "emergency");
  eq(control(q, w, admin, parse("/resume")!), false);
  host.confirm = true;
  w.recover();
  eq(control(q, w, admin, parse("/resume")!), true);
  eq(
    control(q, w, admin, {
      action: "decision",
      issue: 1,
      changeId: "decision1",
      reason: "ok",
    }),
    true,
  );
  eq(q.audits().length, 5);
  q.close();
});
Deno.test("管理 API は未送信と照合待ちを分け、配信内容や機密案件を含めない", () => {
  const q = new Queue(), m = new MockServices();
  const view = () => snapshot(q, { id: "viewer", grants: ["view"] });
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    q.receive(opened(3), false, "private", "security");
    m.importThread(2, "mock", "report", "request");
    m.loseReceipt = "discord";
    q.outbox.reserve(1, "follow-up", ["discord"], "synthetic-content");
    eq(view().pending, 7);
    for (let i = 0; i < 4; i++) q.outbox.drain(m);
    // Simulate a pre-existing reservation that must not affect visible counts.
    q.outbox.reserve(3, "held", ["discord"], "private-content");
    const state = view();
    eq(state.pending, 3);
    const counts = state.delivery.find((r) => r.target === "discord")!;
    eq(counts.pending, 3);
    eq(counts.uncertain, 1);
    eq(counts.exhausted, 1);
    eq(JSON.stringify(state).includes("-content"), false);
    eq(JSON.stringify(state).includes("Floorp/discord/"), false);
  } finally {
    m.close();
    q.close();
  }
});
Deno.test("管理APIは外部Originと未定義コマンドを拒否", async () => {
  const { handler, q } = demoServer();
  const url = "http://127.0.0.1:8787";
  const post = (body: string, origin = url) =>
    handler(
      new Request(url + "/api", {
        method: "POST",
        headers: { origin, "content-type": "text/plain" },
        body,
      }),
    );
  eq((await post("/pause", "https://other")).status, 403);
  eq((await post("/merge")).status, 403);
  const paused = await (await post("/pause")).json();
  eq(paused.mode, "paused");
  eq(paused.metrics.newIssues.open, 5);
  eq(paused.metrics.backlog.open, 0);
  eq(paused.metrics.firstReview.meanSeconds, null);
  eq(
    paused.delivery.reduce(
      (sum: number, item: { pending: number }) => sum + item.pending,
      0,
    ),
    paused.pending,
  );
  q.close();
});
disk("環境削除と解放記録の間で停止しても同じ世代の終了確認から復旧", (path) => {
  const host = new MockGVisor();
  let q = new Queue(path);
  q.receive(opened(1));
  q.receive(opened(2));
  const job = new Worker(q, host).start()!;
  q.prepareStop(job, "checkpoint", { stage: "reporter", reason: "steps" });
  eq(host.destroy("1/1"), true);
  q.close();
  q = new Queue(path);
  eq(q.claim(), null);
  const w = new Worker(q, host);
  eq(w.recover(), true);
  eq(w.start()?.issue, 2);
  eq(host.destroy("1/1"), true);
  eq(host.active?.id, "2/1");
  q.close();
});
Deno.test("同じ失敗の反復を保留し、契約枠なしではACPを起動しない", () => {
  const q = new Queue(), w = new Worker(q, new MockGVisor());
  q.receive(opened(1));
  for (let i = 0; i < 2; i++) {
    w.stop(w.start()!, "ref", { stage: "failed", reason: "same" });
  }
  eq(q.get(1)?.hold, "unchanged");
  eq(w.start(), null);
  q.resume(1, "fix", "fixed");
  const unexpected = (): never => {
    throw Error("unexpected ACP");
  };
  eq(
    w.runSession(
      w.start()!,
      "implement",
      { resume: unexpected, create: unexpected },
      { report: "r", criteria: "c", diff: "d", evidence: "e" },
      false,
    ),
    null,
  );
  eq(q.get(1)?.hold, "quota");
  eq(q.sessions().length, 0);
  q.close();
});
for (const prior of [false, true]) {
  disk("緊急停止記録直後の再起動で中断を優先 prior=" + prior, (path) => {
    const host = new MockGVisor();
    let q = new Queue(path);
    q.receive(opened(1));
    const job = new Worker(q, host).start()!;
    if (prior) {
      q.prepareStop(job, "saved-before-stop", { stage: "qa", sha: sample.sha });
    }
    q.setMode("emergency");
    q.close();
    q = new Queue(path);
    try {
      const worker = new Worker(q, host);
      host.confirm = false;
      eq(worker.recover(), false);
      eq(q.get(1)?.stage, "working");
      eq(q.stopPlan(job)?.next.stage, "blocked");
      host.confirm = true;
      eq(worker.recover(), true);
      eq(q.get(1)?.hold, "interrupted");
      eq(q.get(1)?.checkpoint, prior ? "saved-before-stop" : "1/1");
      eq(q.mode(), "emergency");
    } finally {
      q.close();
    }
  });
}
disk("初版DBの進行中案件・手動順位を移行し枠を保護", (path) => {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE jobs(seq INTEGER PRIMARY KEY,issue INTEGER UNIQUE,stage TEXT,backlog INTEGER,priority INTEGER,manual INTEGER,attempt INTEGER,sha TEXT,expected TEXT,checkpoint TEXT,reason TEXT);
 INSERT INTO jobs VALUES(1,42,'working',0,3,1,4,NULL,NULL,'ref',NULL);`,
  );
  db.close();
  const q = new Queue(path);
  q.receive(opened(2));
  eq(q.claim(), null);
  eq(q.get(42)?.manual, 1);
  eq(q.get(42)?.attempt, 4);
  eq(q.get(42)?.checkpoint, "ref");
  q.close();
});
