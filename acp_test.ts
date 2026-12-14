import { runACP, type Transport } from "./acp.ts";
import { control, discord, parse } from "./controls.ts";
import { connect, MockGVisor, Worker } from "./worker.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + " got " + a);
}
const task = { report: "R", criteria: "C", diff: "DIFF", evidence: "EVIDENCE" };
function fake(
  load: boolean,
  hang = false,
  onRequest: (method: string) => void = () => {},
) {
  const received: string[] = [];
  let pipe: ReadableStreamDefaultController<Uint8Array>;
  const output = new ReadableStream<Uint8Array>({
    start(c) {
      pipe = c;
    },
  });
  function emit(msg: object) {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n",
    );
    pipe.enqueue(bytes.slice(0, -2));
    pipe.enqueue(bytes.slice(-2));
  }
  const input = new WritableStream<Uint8Array>({
    write(data) {
      const line = new TextDecoder().decode(data);
      received.push(line);
      const { id, method, params } = JSON.parse(line);
      if (hang || !method) return;
      onRequest(method);
      if (method === "initialize") {
        emit({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: load },
          },
        });
      }
      if (method === "session/new") {
        emit({ id, result: { sessionId: "fresh" } });
      }
      if (method === "session/load") emit({ id, result: {} });
      if (method === "session/prompt") {
        emit({ method: "session/request_permission", id: "approval" });
        for (const sessionId of ["foreign", params.sessionId]) {
          emit({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "結果" },
              },
            },
          });
        }
        emit({ id, result: { stopReason: "end_turn" } });
      }
    },
  });
  const transport: Transport = {
    input,
    output,
    stop() {
      pipe.close();
      return Promise.resolve();
    },
  };
  return { transport, received };
}
for (const load of [true, false]) {
  Deno.test(
    "ACP 分割フレーム・権限拒否・別セッション除外 load=" + load,
    async () => {
      const q = new Queue();
      q.receive(opened(1));
      const j = q.claim()!;
      q.saveSession(j, "implement", "old", "saved-ref");
      const { received, transport } = fake(load);
      try {
        const r = await runACP(
          q,
          j,
          "implement",
          transport,
          "/work",
          task,
          AbortSignal.timeout(3000),
        );
        eq(r.text, "結果");
        eq(r.session, load ? "old" : "fresh");
        eq(received.join("").includes("cancelled"), true);
        eq(received.join("").includes("saved-ref"), true);
        eq(received.join("").includes("EVIDENCE"), false);
      } finally {
        q.close();
      }
    },
  );
}
Deno.test("ACP 無応答中のキャンセルで作業枠は維持", async () => {
  const q = new Queue();
  q.receive(opened(1));
  const j = q.claim()!;
  const { transport } = fake(false, true);
  const c = new AbortController();
  const promise = runACP(q, j, "implement", transport, "/work", task, c.signal);
  setTimeout(() => c.abort(), 10);
  try {
    await promise;
    throw Error("should cancel");
  } catch (e) {
    eq((e as Error).name, "AbortError");
  }
  eq(q.get(1)?.stage, "working");
  q.close();
});

Deno.test("Discord の緊急停止は ACP 応答も終了応答も待たず、環境削除確認まで枠を保持", async () => {
  const q = new Queue(), host = new MockGVisor(), worker = new Worker(q, host);
  q.receive(opened(1));
  q.receive(opened(2));
  const job = worker.start()!;
  host.confirm = false;
  const users = new Map([["staff", ["emergency", "resume"] as const]]);
  const roles = new Map([["ops", ["emergency", "resume"] as const]]);
  const admin = discord("staff", ["ops"], users, roles)!;
  const denied = discord("staff", [], users, roles)!;
  const command = parse("/emergency")!;
  let started!: () => void, finish!: () => void;
  const writing = new Promise<void>((resolve) => started = resolve);
  const pending = new Promise<void>((resolve) => finish = resolve);
  const { transport } = fake(false, true);
  transport.input = new WritableStream<Uint8Array>({
    write() {
      started();
    },
  });
  let stops = 0;
  const close = transport.stop;
  transport.stop = async () => {
    stops++;
    await pending;
    await close();
  };
  const timeout = new AbortController();
  const result = worker.runACP(
    job,
    "implement",
    () => transport,
    "/work",
    task,
    timeout.signal,
    true,
  )
    .then(() => "unexpected", (e: Error) => e.name);
  try {
    await writing;
    eq(control(q, worker, denied, command), false);
    eq(stops, 0);
    eq(control(q, worker, admin, command), true);
    eq(stops, 1);
    eq(q.mode(), "emergency");
    eq(q.stopPlan(job)?.next.stage, "blocked");
    eq(q.get(1)?.stage, "working");
    eq(control(q, worker, admin, parse("/resume")!), false);
    eq(worker.start(), null);
    const audits = q.audits();
    eq(audits[0].allowed, 0);
    eq(audits[1].actor, "discord/staff");
    eq(audits[1].allowed, 1);
    eq(audits[1].before, '"running"');
    eq(audits[1].after, '"emergency"');
    finish();
    eq(await result, "AbortError");
    eq(stops, 1);
    eq(q.get(1)?.stage, "working");
    host.confirm = true;
    eq(worker.recover(), true);
    eq(q.get(1)?.hold, "interrupted");
    eq(control(q, worker, admin, parse("/resume")!), true);
    eq(worker.start()?.issue, 2);
  } finally {
    finish();
    timeout.abort();
    await result;
    q.close();
  }
});

Deno.test("利用枠なし・古い世代では ACP 通信を作らない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const job = worker.start()!;
    let openedCount = 0;
    const open = (): Transport => {
      openedCount++;
      throw Error("unexpected start");
    };
    const signal = new AbortController().signal;
    eq(
      await worker.runACP(job, "triage", open, "/work", task, signal, false),
      null,
    );
    eq(q.get(1)?.hold, "quota");
    eq(q.resume(1, "quota-restored", "available"), true);
    worker.start();
    const result = await worker.runACP(
      job,
      "triage",
      open,
      "/work",
      task,
      signal,
      true,
    )
      .then(() => "unexpected", (e: Error) => e.message);
    eq(result, "Inactive claim");
    eq(openedCount, 0);
  } finally {
    q.close();
  }
});
Deno.test("限定要約を受ける調査セッションは新規作成し、応答前に途切れても再起動後に再接続しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    q.saveSession(job, "investigate", "earlier", "ref");
    for (const first of [true, false]) {
      const { transport, received } = fake(true);
      let failed = false;
      try {
        await runACP(
          q,
          job,
          "investigate",
          transport,
          "/work",
          { ...task, singleUse: first },
          new AbortController().signal,
          () => {
            if (first) throw Error("stop before prompt");
          },
        );
      } catch {
        failed = true;
      }
      eq(failed, true);
      eq(received.join("").includes("session/load"), false);
      eq(received.join("").includes("session/new"), true);
      eq(received.join("").includes("session/prompt"), false);
      eq(q.singleUseSession("fresh"), true);
      q.close();
      q = new Queue(path);
    }
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("交代した会話 ID を再起動後に別の担当や別案件の新規会話として使わない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const first = q.claim()!;
    q.saveSession(first, "implement", "fresh", "origin");
    q.saveSession(first, "implement", "replacement", "newer");
    q.close();
    q = new Queue(path);
    for (const role of ["verify", "implement"] as const) {
      const job = role === "verify" ? first : q.claim()!;
      const { transport, received } = fake(false);
      const sent = await runACP(
        q,
        job,
        role,
        transport,
        "/work",
        task,
        new AbortController().signal,
      ).then(() => true, () => false);
      eq(sent, false);
      eq(received.join("").includes("session/prompt"), false);
      if (role === "verify") {
        q.release(first, "hold", { stage: "reporter", reason: "pending" });
      }
    }
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("単発の会話は同期経路でも再接続せず、新しい会話を作る", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    q.saveSession(job, "investigate", "restricted", "ref", true);
    let loads = 0;
    const result = connect(q, job, "investigate", {
      resume: () => {
        loads++;
        return true;
      },
      create: () => "new",
    }, task);
    eq(loads, 0);
    eq(result, "new");
  } finally {
    q.close();
  }
});

Deno.test("送信直前に実装会話が交代した場合は以前の会話へ依頼を送らない", async () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    const { transport, received } = fake(false);
    const sent = await runACP(
      q,
      job,
      "implement",
      transport,
      "/work",
      task,
      new AbortController().signal,
      () => q.saveSession(job, "implement", "peer", "ref"),
    ).then(() => true, () => false);
    eq(sent, false);
    eq(received.join("").includes("session/prompt"), false);
    eq(q.sessions()[0]?.session, "peer");
  } finally {
    q.close();
  }
});

for (const phase of ["session/load", "session/new", "session/prompt"]) {
  Deno.test(
    "会話の応答待ちに別接続で担当が変われば古い結果を反映しない " + phase,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const q = new Queue(path), peer = new Queue(path);
      try {
        q.receive(opened(3));
        const job = q.claim()!;
        q.saveSession(job, "review", "prior", "ref");
        const { transport, received } = fake(
          phase !== "session/new",
          false,
          (method) => {
            if (method === phase) {
              peer.saveSession(job, "review", "newer", "other");
            }
          },
        );
        const outcome = await runACP(
          q,
          job,
          "review",
          transport,
          "/work",
          task,
          new AbortController().signal,
        ).then(() => true, () => false);
        eq(outcome, false);
        eq(q.sessionPointer(3, "review")?.session, "newer");
        eq(
          received.join("").includes("session/prompt"),
          phase === "session/prompt",
        );
      } finally {
        q.close();
        peer.close();
        Deno.removeSync(path);
      }
    },
  );
}

for (
  const phase of [
    "initialize-new",
    "initialize-load",
    "session/new",
    "session/load",
  ]
) {
  Deno.test(
    "利用許可が失効した応答で担当の会話を開いたり保存しない " + phase,
    async () => {
      const q = new Queue();
      try {
        q.receive(opened(3));
        const job = q.claim()!;
        const prior = phase.endsWith("load");
        if (prior) q.saveSession(job, "review", "prior", "ref");
        let allowed = true;
        const methods: string[] = [];
        const { transport } = fake(prior, false, (method) => {
          methods.push(method);
          if (method === phase.split("-")[0]) allowed = false;
        });
        const saved = q.saveSession.bind(q);
        let writes = 0;
        q.saveSession = (...args) => {
          writes++;
          return saved(...args);
        };
        const result = await runACP(
          q,
          job,
          "review",
          transport,
          "/work",
          task,
          new AbortController().signal,
          {
            checkGrant: () => {
              if (!allowed) throw Error("Expired");
            },
          },
        ).then(() => true, () => false);
        eq(result, false);
        eq(
          methods.join(","),
          phase.startsWith("initialize") ? "initialize" : "initialize," + phase,
        );
        eq(writes, 0);
        eq(q.sessionPointer(3, "review")?.session, prior ? "prior" : undefined);
      } finally {
        q.close();
      }
    },
  );
}
