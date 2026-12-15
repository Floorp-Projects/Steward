import { jiraWorkflowClient } from "./jira_workflow_client.ts";
import { DatabaseSync } from "node:sqlite";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { inspectTracking } from "./tracking_snapshot.ts";
import { snapshot } from "./controls.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { site, TrackingFixture } from "./testing/services.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { trackingScope } from "./tracking.ts";
import { deliverServices } from "./service_delivery.ts";
import type {
  JiraApproval,
  JiraIntent,
  JiraReceipt,
  JiraWorkflow,
} from "./jira_workflow.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected workflow state");
}
const signal = new AbortController().signal;
async function setup(path: string) {
  const q = new Queue(path),
    ledger = new TrackingLedger(path),
    cloud = new TrackingFixture();
  q.receive(opened(88));
  const op = q.outbox.pending("jira")[0];
  const approval: JiraApproval = {
    issue: 88,
    scope: await trackingScope(site),
    task: "23",
    key: "DEMO-1",
    operation: op.id,
    stage: "queued",
    revision: q.revision(88),
    receipt: "jira/23/issue/23",
    from: "10",
    to: "20",
    transition: "30",
    version: "v1",
    approval: "review-1",
  };
  const writes: JiraIntent[] = [];
  const state = {
    approval: approval as JiraApproval | null,
    result: null as JiraReceipt | null,
    version: "v1",
    reads: 0,
  };
  const workflow: JiraWorkflow = {
    guarantee: "compare-and-transition",
    reviewed: (issue) => issue === 88 ? state.approval : null,
    read: (ref) => {
      state.reads++;
      return Promise.resolve({
        ...ref,
        status: "10",
        version: state.version,
        available: [{ id: "30", to: "20" }],
      });
    },
    transitionIfUnchanged(intent) {
      writes.push(intent);
      throw Error("reply lost");
    },
    lookup: () => Promise.resolve(state.result),
  };
  const run = (queue = q, store = ledger, w = workflow) =>
    deliverServices(
      queue,
      {
        tracking: {
          ...cloud.options(queue),
          ledger: store,
          spaceKey: "DEMO",
          workflow: w,
        },
      },
      signal,
      "jira",
    );
  return { q, ledger, cloud, workflow, run, writes, state, approval };
}
Deno.test("Jira の復元検査では進捗と遷移を分けて照合し、別の履歴や受領に結び付いたコピーを保留", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const checkCopy = async () => {
    const file = { path, digest: snapshotDigest(path) };
    return await inspectTracking(file, file);
  };
  try {
    const { q, ledger, state, run, writes } = await setup(path);
    try {
      await run();
    } finally {
      q.close();
      ledger.close();
    }
    const open = await checkCopy();
    check(
      open?.transitions.pending === 1 && open.confirmed === 1 &&
        !open.uncertain,
    );
    const queue = new Queue(path), tracking = new TrackingLedger(path);
    try {
      state.result = {
        kind: "transitioned",
        intent: writes[0],
        event: "event-2",
        version: "v2",
      };
      await run(queue, tracking);
    } finally {
      queue.close();
      tracking.close();
    }
    const done = await checkCopy();
    check(
      done?.transitions.transitioned === 1 && !done.transitions.pending &&
        !done.releaseAllowed,
    );
    for (
      const column of [
        "event='other'",
        "intent=json_set(intent,'$.revision',0)",
        "intent=json_set(intent,'$.task','42')",
        "intent=json_set(intent,'$.approval','')",
        "receipt=json_set(receipt,'$.version','v1')",
      ]
    ) {
      const db = new DatabaseSync(path);
      const old = db.prepare("SELECT * FROM jira_workflow_writes").get()!;
      try {
        db.exec("UPDATE jira_workflow_writes SET " + column);
      } finally {
        db.close();
      }
      check(!await checkCopy());
      const restore = new DatabaseSync(path);
      try {
        restore.prepare(
          "UPDATE jira_workflow_writes SET intent=?,receipt=?,event=?",
        ).run(old.intent, old.receipt, old.event);
      } finally {
        restore.close();
      }
    }
    check((await checkCopy())?.transitions.transitioned === 1);
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("Jira の進捗受領と遷移結果を分離し、別接続と再起動後にも旧承認で再送しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, state, writes, run, cloud } = await setup(path);
  try {
    const other = new Queue(path), peer = new TrackingLedger(path);
    try {
      cloud.lose = true;
      await run();
      check(!writes.length && q.outbox.pending("jira")[0]?.uncertain);
      cloud.lose = false;
      await Promise.all([run(), run(other, peer)]);
      check(writes.length === 1 && !q.outbox.pending("jira").length);
      check(q.jira.waiting() === 1);
    } finally {
      other.close();
      peer.close();
    }
  } finally {
    q.close();
    ledger.close();
  }
  const reopened = new Queue(path), store = new TrackingLedger(path);
  try {
    state.approval = null;
    const intent = writes[0];
    const received: JiraReceipt = {
      kind: "transitioned",
      intent,
      event: "event-1",
      version: "v2",
    };
    for (
      const bad of [
        null,
        { ...received, kind: "ambiguous" } as unknown as JiraReceipt,
        { ...received, version: "v1" },
        { ...received, event: "" },
        { ...received, intent: { ...intent, to: "10" } },
        { ...received, intent: { ...intent, task: "24" } },
      ]
    ) {
      state.result = bad;
      await run(reopened, store);
      check(reopened.jira.waiting() === 1);
    }
    state.result = received;
    await run(reopened, store);
    check(
      reopened.jira.waiting() === 0 && writes.length === 1 &&
        cloud.writes.length === 1,
    );
  } finally {
    reopened.close();
    store.close();
    Deno.removeSync(path);
  }
});
Deno.test("Jira の手動変更・承認撤回・別案件・別遷移・緊急停止を上書きしない", async () => {
  const { q, ledger, workflow, state, run, writes, approval } = await setup(
    ":memory:",
  );
  try {
    for (
      const change of [
        { revision: 0 },
        { operation: 21 },
        { scope: "other" },
        { key: "OTHER-1" },
        { task: "22" },
        { receipt: "other" },
        { stage: "working" as const },
        { from: "12" },
        { to: "21" },
        { transition: "31" },
        { version: "old" },
      ]
    ) {
      state.approval = { ...approval, ...change };
      await run();
      check(!writes.length);
    }
    state.approval = approval;
    for (
      const action of [() => {
        state.approval = null;
      }, () => {
        q.requestMode("emergency");
        q.requestMode("running");
      }, () => {
        q.claim();
      }]
    ) {
      state.approval = approval;
      await run(q, ledger, {
        ...workflow,
        read: async (...args) => {
          const data = await workflow.read(...args);
          action();
          return data;
        },
      });
      check(!writes.length && q.jira.waiting() === 0);
    }
    check(q.get(88)?.stage === "working");
  } finally {
    q.close();
    ledger.close();
  }
});
Deno.test("Jira の未確認遷移があっても進捗は残し、恒久的な不着が確定したら最新段階だけを扱う", async () => {
  const { q, ledger, state, run, writes, approval, cloud } = await setup(
    ":memory:",
  );
  try {
    await run();
    const first = writes[0];
    check(first && q.jira.waiting() === 1);
    const dashboard = (permission = true, scope = approval.scope) =>
      snapshot(q, { id: "reader", grants: ["view"] }, undefined, undefined, {
        scope,
        ledger,
        origin: site.origin,
        canView: () => permission,
      });
    const counts = (permission = true, scope = approval.scope) =>
      dashboard(permission, scope).jiraWorkflow!;
    const status = (permission = true) =>
      dashboard(permission).jobs[0].links.find((l) => l.kind === "jira")
        ?.workflow;
    check(status() === "uncertain" && status(false) === undefined);
    check(
      counts().uncertain === 1 && counts(false).uncertain === 0 &&
        counts(true, "other").uncertain === 0,
    );
    q.claim();
    const op = q.outbox.pending("jira")[0];
    await run();
    check(cloud.comments.length === 1);
    const step = ledger.get("Floorp/jira/88/" + op.id);
    check(step?.result);
    state.approval = {
      ...approval,
      operation: op.id,
      stage: "working",
      receipt: step.result.receipt,
      revision: q.revision(88),
      approval: "review-2",
    };
    await run();
    check(writes.length === 1);
    state.result = {
      kind: "fenced-absent",
      intent: first,
      version: "v1",
      event: "rejection-1",
    };
    q.requestMode("paused");
    await run();
    check(q.jira.waiting() === 0 && writes.length === 1);
    check(counts().rejected === 1 && counts(false).rejected === 0);
    check(status() === "rejected" && status(false) === undefined);
    q.requestMode("running");
    await run();
    check(writes.at(-1)?.stage === "working" && q.jira.waiting() === 1);
    check(counts().uncertain === 1 && counts().rejected === 0);
    await run();
    check(q.jira.waiting() === 1);
    state.result = {
      kind: "transitioned",
      intent: writes[1],
      version: "v2",
      event: "rejection-1",
    };
    await run();
    check(q.jira.waiting() === 1);
    state.result = { ...state.result, event: "event-2" };
    await run();
    check(q.jira.waiting() === 0 && writes.slice().length === 2);
    check(counts().uncertain === 0 && counts().rejected === 0);
    check(status() === undefined);
  } finally {
    q.close();
    ledger.close();
  }
});
Deno.test("Jira の受領後または状態取得中に元の進捗内容が変われば同じ段階でも遷移しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, workflow, run, state, writes, approval } = await setup(
    path,
  );
  const db = new DatabaseSync(path);
  try {
    state.approval = null;
    await run();
    state.approval = approval;
    const change = db.prepare(
      "UPDATE operations SET payload=payload||' ' WHERE id=?",
    );
    await run(q, ledger, {
      ...workflow,
      read(...args) {
        change.run(approval.operation);
        return workflow.read(...args);
      },
    });
    check(state.reads === 1 && writes.length === 0 && q.jira.waiting() === 0);
    await run();
    check(state.reads === 1 && writes.length === 0 && q.jira.waiting() === 0);
  } finally {
    db.close();
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
});

Deno.test("Jira の状態・受領取得で同期処理が期限を越えたら遷移せず、受領照合のみ再開", async () => {
  const { q, ledger, workflow, state, run, writes } = await setup(":memory:");
  const stall = () =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  try {
    await run(q, ledger, {
      ...workflow,
      readTimeoutMs: 25,
      read(...args) {
        stall();
        return workflow.read(...args);
      },
    });
    check(!writes.length && !q.jira.waiting());
    await run();
    check(writes.length === 1 && q.jira.waiting() === 1);
    state.result = {
      kind: "transitioned",
      intent: writes[0],
      event: "event-1",
      version: "v2",
    };
    await run(q, ledger, {
      ...workflow,
      readTimeoutMs: 25,
      lookup(...args) {
        stall();
        return workflow.lookup(...args);
      },
    });
    check(q.jira.waiting() === 1);
    await run();
    check(!q.jira.waiting() && writes.length === 1);
  } finally {
    q.close();
    ledger.close();
  }
});

Deno.test("Jira の事前照合中に中断しても遅着した結果で遷移しない", async () => {
  const { q, ledger, workflow, writes, cloud } = await setup(":memory:");
  try {
    const cancel = new AbortController();
    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const pending = deliverServices(
      q,
      {
        tracking: {
          ...cloud.options(q),
          ledger,
          spaceKey: "DEMO",
          workflow: {
            ...workflow,
            read: async (...args) => {
              reading.resolve();
              await gate.promise;
              return workflow.read(...args);
            },
          },
        },
      },
      cancel.signal,
      "jira",
    );
    await reading.promise;
    cancel.abort();
    await pending;
    gate.resolve();
    await Promise.resolve();
    check(!writes.length && q.jira.waiting() === 0);
  } finally {
    q.close();
    ledger.close();
  }
});
Deno.test("別接続からの停止・再開で Jira の状態照合が応答しなくても中断し、送信済みの遷移は保留する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, writes, workflow, run } = await setup(path);
  const peer = new Queue(path);
  try {
    for (const phase of ["read", "lookup"]) {
      if (phase === "lookup") await run();
      const stalled = Promise.withResolvers<null>();
      let stopped = false, timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stalled.resolve(null);
      }, 800);
      try {
        const stall = (_: unknown, s: AbortSignal) => {
          s.addEventListener("abort", () => stopped = true);
          peer.requestMode("emergency");
          peer.requestMode("running");
          return stalled.promise;
        };
        await run(q, ledger, { ...workflow, [phase]: stall });
        check(stopped && !timedOut);
        const count = phase === "read" ? 0 : 1;
        check(writes.length === count && q.jira.waiting() === count);
      } finally {
        clearTimeout(timer);
        stalled.resolve(null);
      }
    }
  } finally {
    peer.close();
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("Jira 遷移の送信開始後に運転世代が変わっても書き込みの結果を待ち、再送しない", async () => {
  const { q, ledger, workflow, run } = await setup(":memory:");
  let completed = false, aborted = false, writes = 0;
  try {
    const policy: JiraWorkflow = {
      ...workflow,
      async transitionIfUnchanged(_intent, s) {
        writes++;
        q.requestMode("emergency");
        q.requestMode("running");
        await new Promise((resolve) => setTimeout(resolve, 180));
        aborted = s.aborted;
        completed = true;
        throw Error("lost");
      },
    };
    await run(q, ledger, policy);
    check(completed && !aborted && q.jira.waiting() === 1);
    await run(q, ledger, policy);
    check(writes === 1 && q.jira.waiting() === 1);
  } finally {
    q.close();
    ledger.close();
  }
});

for (const kind of ["transitioned", "fenced-absent"] as const) {
  Deno.test(
    "Jira 条件付き変更の応答消失後に同じ実行先だけで照合 " + kind,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { q, ledger, run, workflow, approval } = await setup(path);
      const origin = "https://workflow.invalid";
      const prefix = "/v1/jira/" + approval.scope;
      const sends: JiraIntent[] = [];
      const requests: string[] = [];
      const nonces = new Set<string>();
      let variant = "duplicate";
      const client = (host = origin) =>
        jiraWorkflowClient(
          host,
          approval.scope,
          workflow.reviewed,
          async (req) => {
            requests.push(req.method + " " + req.url);
            check(
              req.redirect === "error" && req.credentials === "omit" &&
                req.cache === "no-store",
            );
            if (req.method === "POST") {
              check(req.url === origin + prefix + "/transitions");
              const payload = await req.json();
              sends.push(payload.intent);
              throw Error("receipt lost");
            }
            const nonce = req.headers.get("X-Steward-Nonce");
            check(req.method === "GET" && nonce && !nonces.has(nonce));
            nonces.add(nonce);
            if (req.url === origin + prefix + "/tasks/23") {
              const t = { id: "30", to: "20" };
              return Response.json({
                nonce,
                scope: approval.scope,
                key: approval.key,
                task: "23",
                status: "10",
                version: "v1",
                available: variant === "duplicate" ? [t, t] : [t],
              });
            }
            check(
              req.url ===
                origin + prefix + "/transitions/88/" + approval.operation,
            );
            const intent = { ...sends[0] };
            if (variant === "wrong") intent.approval = "other";
            const receipt = {
              nonce: variant === "stale" ? "old" : nonce,
              kind,
              intent,
              event: "event-42",
              version: "v2",
            };
            if (variant === "extra") Object.assign(receipt, { pending: true });
            return Response.json(receipt);
          },
        );
      try {
        try {
          await run(q, ledger, client());
          check(
            Number(sends.length) === 0 && q.jira.waiting() === 0 &&
              requests.length === 1,
          );
          variant = "ok";
          await run(q, ledger, client());
          check(
            Number(sends.length) === 1 && q.jira.waiting() === 1 &&
              sends[0].authority === origin,
          );
        } finally {
          q.close();
          ledger.close();
        }
        const reopened = new Queue(path), store = new TrackingLedger(path);
        try {
          const before = requests.length;
          await run(reopened, store, client("https://elsewhere.invalid"));
          check(requests.length === before && reopened.jira.waiting() === 1);
          for (variant of ["wrong", "stale", "extra"]) {
            await run(reopened, store, client());
            check(reopened.jira.waiting() === 1);
          }
          variant = "ok";
          await run(reopened, store, client());
          await run(reopened, store, client());
          check(
            !reopened.jira.waiting() && requests.length === before + 4 &&
              sends.length === 1,
          );
          check(
            reopened.jira.unresolved(approval.scope).length ===
              (kind === "transitioned" ? 0 : 1),
          );
        } finally {
          reopened.close();
          store.close();
        }
        const file = { path, digest: snapshotDigest(path) };
        const result = await inspectTracking(file, file);
        check(
          result?.transitions[
            kind === "transitioned" ? "transitioned" : "rejected"
          ] === 1,
        );
      } finally {
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("Jira 遷移の照合は進捗台帳の取り違えと照会中の進捗喪失を区別して保留", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, run, writes, state, workflow } = await setup(file);
  const other = new TrackingLedger(":memory:");
  const db = new DatabaseSync(file);
  try {
    await run();
    state.result = {
      kind: "transitioned",
      intent: writes[0],
      event: "done",
      version: "v2",
    };
    let reads = 0;
    const probe = {
      ...workflow,
      lookup: () => {
        reads++;
        return Promise.resolve(state.result);
      },
    };
    await run(q, other, probe);
    check(q.jira.waiting() === 1 && reads === 0);
    const id = writes[0].operation;
    const saved = db.prepare("SELECT payload FROM operations WHERE id=?").get(
      id,
    )!;
    await run(q, ledger, {
      ...probe,
      lookup: () => {
        db.prepare(
          "UPDATE operations SET payload=json_set(payload,'$.detail','changed') WHERE id=?",
        ).run(id);
        return probe.lookup();
      },
    });
    check(q.jira.waiting() === 1 && Number(reads) === 1);
    db.prepare("UPDATE operations SET payload=? WHERE id=?").run(
      saved.payload,
      id,
    );
    await run(q, ledger, probe);
    check(!q.jira.waiting() && Number(reads) === 2 && writes.length === 1);
  } finally {
    q.close();
    ledger.close();
    other.close();
    db.close();
    Deno.removeSync(file);
  }
});

Deno.test("Jira 遷移は進捗の送信回・世代と掲載元を照合し、読取中の変化から再審査する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, state, writes, workflow, run, approval } = await setup(
    path,
  );
  const db = new DatabaseSync(path);
  try {
    state.approval = null;
    await run();
    state.approval = approval;
    const op = approval.operation;
    const edit = (fields: string) =>
      db.prepare("UPDATE operations SET " + fields + " WHERE id=?").run(op);
    const restore = () => edit("tries=1,generation=0,error=NULL");
    for (
      const fields of [
        "tries=0",
        "generation=-1",
        "error='not sent'",
        "tries=1.5",
      ]
    ) {
      edit(fields);
      await run();
      check(!writes.length && !state.reads);
      restore();
    }
    db.prepare("UPDATE tracking_steps SET serial=serial+500 WHERE serial=?")
      .run(op);
    await run();
    check(!writes.length && !state.reads);
    db.prepare("UPDATE tracking_steps SET serial=? WHERE serial=?").run(
      op,
      op + 500,
    );
    for (const fields of ["tries=2", "generation=1"]) {
      await run(q, ledger, {
        ...workflow,
        read: async (...args) => {
          const result = await workflow.read(...args);
          edit(fields);
          return result;
        },
      });
      check(!writes.length);
      restore();
    }
    await run();
    check(writes.length === 1);
    state.result = {
      kind: "transitioned",
      intent: writes[0],
      event: "ok",
      version: "v2",
    };
    await run(q, ledger, {
      ...workflow,
      lookup: () => {
        edit("error='not sent'");
        return Promise.resolve(state.result);
      },
    });
    check(q.jira.waiting() === 1);
    restore();
    await run();
    check(!q.jira.waiting() && writes.length === 1);
  } finally {
    db.close();
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("読めない別案件の Jira 予約があっても正常な照合を進め、照会中に変わった宛先へ結果を保存しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, state, writes, workflow, run, approval } = await setup(
    path,
  );
  const db = new DatabaseSync(path);
  try {
    await run();
    state.result = {
      kind: "transitioned",
      intent: writes[0],
      event: "event",
      version: "v2",
    };
    db.prepare(
      "INSERT INTO jira_workflow_writes(operation,issue,scope,intent) VALUES(10003,99,?,'{')",
    ).run(approval.scope);
    let reads = 0;
    await run(q, ledger, {
      ...workflow,
      lookup: () => {
        reads++;
        db.prepare("UPDATE jira_workflow_writes SET issue=98 WHERE operation=?")
          .run(approval.operation);
        return Promise.resolve(state.result);
      },
    });
    check(reads === 1 && q.jira.waiting() === 2);
    await run(q, ledger, {
      ...workflow,
      lookup: () => {
        reads++;
        return Promise.resolve(state.result);
      },
    });
    check(reads === 1 && q.jira.waiting() === 2);
    db.prepare("UPDATE jira_workflow_writes SET issue=88 WHERE operation=?")
      .run(approval.operation);
    await run();
    check(q.jira.waiting() === 1 && writes.length === 1);
    db.prepare("UPDATE jira_workflow_writes SET receipt='{' WHERE issue=88")
      .run();
    const rows = q.jira.unresolved(approval.scope);
    check(rows.some((r) => r.issue === 88 && r.uncertain === 1));
  } finally {
    db.close();
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("破損した遷移受領を成功と数えず、進捗を追記しても次の状態変更を止める", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, ledger, state, approval, run, writes, cloud, workflow } =
    await setup(path);
  const db = new DatabaseSync(path);
  try {
    await run();
    state.result = {
      kind: "transitioned",
      intent: writes[0],
      event: "accepted",
      version: "v2",
    };
    await run();
    const original =
      db.prepare("SELECT receipt FROM jira_workflow_writes WHERE issue=88")
        .get()!.receipt;
    const set = db.prepare(
      "UPDATE jira_workflow_writes SET receipt=? WHERE operation=?",
    );
    q.claim();
    const op = q.outbox.pending("jira")[0];
    state.approval = null;
    await run();
    check(cloud.comments.length === 1);
    state.approval = {
      ...approval,
      operation: op.id,
      stage: "working",
      revision: q.revision(88),
      receipt: ledger.get("Floorp/jira/88/" + op.id)!.result!.receipt,
      approval: "next",
    };
    for (
      const value of [
        "{",
        "null",
        "{}",
        ...[
          { kind: "unknown" },
          { version: "v1" },
          { event: "other" },
          { version: "" },
        ].map((p) => JSON.stringify({ ...JSON.parse(String(original)), ...p })),
      ]
    ) {
      set.run(value, approval.operation);
      const dashboard = snapshot(
        q,
        { id: "viewer", grants: ["view"] },
        undefined,
        undefined,
        {
          ledger,
          scope: approval.scope,
          origin: site.origin,
          canView: () => true,
        },
      );
      check(
        dashboard.jiraWorkflow?.uncertain === 1 &&
          !dashboard.jiraWorkflow.rejected,
      );
      check(q.jira.waiting() === 1);
      check(inspectSnapshot(path, snapshotDigest(path))?.jiraTransitions === 1);
      await run();
      check(writes.length === 1);
    }
    set.run(original, approval.operation);
    await run(q, ledger, {
      ...workflow,
      read: async (...args) => {
        const r = await workflow.read(...args);
        set.run("{}", approval.operation);
        return r;
      },
    });
    check(writes.length === 1);
    set.run(original, approval.operation);
    await run();
    check(writes.at(-1)?.stage === "working" && writes.slice().length === 2);
  } finally {
    db.close();
    ledger.close();
    q.close();
    Deno.removeSync(path);
  }
});

for (const change of ["期限切れ", "承認撤回"] as const) {
  Deno.test(
    "Jira の書き込み待ち中の" + change + "では遷移予約を残さず再審査",
    async () => {
      const { q, ledger, workflow, run, writes, state, approval } = await setup(
        ":memory:",
      );
      try {
        const claim = q.jira.claim.bind(q.jira);
        let interrupted = false;
        q.jira.claim = (...args) => {
          interrupted = true;
          if (change === "期限切れ") {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 140);
          } else state.approval = null;
          return claim(...args);
        };
        await run(q, ledger, { ...workflow, readTimeoutMs: 100 });
        check(interrupted && !writes.length && !q.jira.waiting());
        q.jira.claim = claim;
        state.approval = approval;
        await run();
        check(writes.length === 1 && q.jira.waiting() === 1);
      } finally {
        q.close();
        ledger.close();
      }
    },
  );
}

Deno.test("Jira の予約確定直後の承認撤回は照合待ちに留め、次回も送信しない", async () => {
  const { q, ledger, run, writes, state, approval } = await setup(":memory:");
  try {
    const claim = q.jira.claim.bind(q.jira);
    q.jira.claim = (...args) => {
      const result = claim(...args);
      if (result) state.approval = null;
      return result;
    };
    await run();
    check(!writes.length && q.jira.waiting() === 1);
    state.approval = approval;
    await run();
    check(!writes.length && q.jira.waiting() === 1);
  } finally {
    q.close();
    ledger.close();
  }
});
