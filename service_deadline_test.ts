import { beforeDeadline } from "./service_deadline.ts";
import { NotSent } from "./outbox.ts";

Deno.test("期限前にだけ未送信を確定し、期限後と停止後の応答は照合に戻す", async () => {
  for (const mode of ["immediate", "late", "stopped", "elapsed"]) {
    const stop = new AbortController();
    let starts = 0;
    const pending = beforeDeadline(
      performance.now() +
        (mode === "elapsed" ? -1 : mode === "late" ? 25 : 1000),
      () => {
        starts++;
        if (mode === "late") {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        if (mode === "stopped") {
          stop.abort(new NotSent());
        }
        throw new NotSent();
      },
      stop.signal,
    );
    if (starts !== (mode === "elapsed" ? 0 : 1)) {
      throw Error("Unexpected dispatch");
    }
    const [result] = await Promise.allSettled([pending]);
    if (
      result.status !== "rejected" ||
      (result.reason instanceof NotSent) !== (mode === "immediate")
    ) {
      throw Error("Wrong dispatch outcome");
    }
  }
});
Deno.test("中断を無視した処理を待ち続けず、終了後の応答を採用しない", async () => {
  const remote = Promise.withResolvers<string>();
  const stop = new AbortController();
  const pending = beforeDeadline(
    performance.now() + 1000,
    () => remote.promise,
    stop.signal,
  );
  stop.abort();
  const [result] = await Promise.allSettled([pending]);
  remote.resolve("late");
  if (result.status !== "rejected") throw Error("Expected interruption");
});
