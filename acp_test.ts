import { runACP, type Transport } from "./acp.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + " got " + a);
}
const task = { report: "R", criteria: "C", diff: "DIFF", evidence: "EVIDENCE" };
function fake(load: boolean, hang = false) {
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
