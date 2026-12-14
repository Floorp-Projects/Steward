import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { TrackingFixture } from "./testing/services.ts";
import { deliverServices } from "./service_delivery.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected shutdown state");
}
for (const fault of ["unresponsive", "stream", "emergency", "mode-stall"]) {
  Deno.test(
    "Jira 事前照合の停止で試行回数を減らさず復帰後に一度だけ登録 " + fault,
    async () => {
      const q = new Queue(),
        ledger = new TrackingLedger(":memory:"),
        cloud = new TrackingFixture();
      try {
        q.receive(opened(88));
        for (let i = 0; i < 3; i++) {
          const cancel = new AbortController();
          let interrupted = false, expired = false;
          const stalled = Promise.withResolvers<Response>();
          const timer = setTimeout(
            () => {
              expired = true;
              stalled.resolve(Response.json({}));
            },
            300,
          );
          try {
            await deliverServices(
              q,
              {
                tracking: {
                  ...cloud.options(q),
                  ledger,
                  spaceKey: "DEMO",
                  send: async (req) => {
                    check(req.method === "GET");
                    req.signal.addEventListener(
                      "abort",
                      () => interrupted = true,
                    );
                    if (fault === "mode-stall") {
                      q.requestMode("emergency");
                      q.requestMode("running");
                      return await stalled.promise;
                    }
                    if (fault === "emergency") {
                      q.requestMode("emergency");
                      q.requestMode("running");
                      return cloud.http(req);
                    }
                    if (fault === "stream") {
                      return new Response(
                        new ReadableStream({
                          cancel: () => stalled.promise.then(() => {}),
                          start(c) {
                            c.enqueue(new TextEncoder().encode("{"));
                            setTimeout(() => cancel.abort(), 5);
                            void stalled.promise.then(() => {
                              try {
                                c.close();
                              } catch { /* cancelled */ }
                            });
                          },
                        }),
                        { headers: { "content-type": "application/json" } },
                      );
                    }
                    cancel.abort();
                    return await stalled.promise;
                  },
                },
              },
              cancel.signal,
              "jira",
            );
            if (fault !== "emergency") check(interrupted && !expired);
            check(
              !cloud.writes.length && q.outbox.pending("jira")[0].tries === 0,
            );
          } finally {
            clearTimeout(timer);
            stalled.resolve(Response.json({}));
          }
        }
        await deliverServices(
          q,
          { tracking: { ...cloud.options(q), ledger, spaceKey: "DEMO" } },
          new AbortController().signal,
          "jira",
        );
        check(cloud.tasks.length === 1 && !q.outbox.pending("jira").length);
      } finally {
        q.close();
        ledger.close();
      }
    },
  );
}
Deno.test("送信を開始してから停止した Jira 登録は成否不明のまま保持し、読取照合だけで復旧", async () => {
  const q = new Queue(),
    ledger = new TrackingLedger(":memory:"),
    cloud = new TrackingFixture();
  const stop = new AbortController();
  try {
    q.receive(opened(88));
    let interrupted = false;
    await deliverServices(
      q,
      {
        tracking: {
          ...cloud.options(q),
          ledger,
          spaceKey: "DEMO",
          send: async (req) => {
            if (req.method === "POST") {
              stop.abort();
              interrupted = req.signal.aborted;
            }
            return await cloud.http(req);
          },
        },
      },
      stop.signal,
      "jira",
    );
    check(
      !interrupted && cloud.tasks.length === 1 &&
        q.outbox.pending("jira")[0]?.uncertain,
    );
    const reads = cloud.reads;
    await deliverServices(
      q,
      { tracking: { ...cloud.options(q), ledger, spaceKey: "DEMO" } },
      new AbortController().signal,
      "jira",
    );
    check(
      cloud.reads > reads && cloud.writes.length === 1 &&
        !q.outbox.pending("jira").length,
    );
  } finally {
    q.close();
    ledger.close();
  }
});
