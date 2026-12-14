import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { dashboardApi } from "./dashboard.ts";
import { opened } from "./demo.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("expected " + b + ", got " + a);
}

Deno.test("月次の集計は明示したときだけ、同じ表示権限・スナップショットと UTC の期間で取得する", async () => {
  const origin = "https://dashboard.example";
  const q = new Queue();
  let granted = true;
  const api = dashboardApi({
    origin,
    queue: q,
    worker: new Worker(q, new MockGVisor()),
    identify: () => ({
      id: "reader",
      grants: granted ? ["view", "pause"] : [],
    }),
  });
  const get = (month?: string, post = false) =>
    api(
      new Request(origin + "/api", {
        method: post ? "POST" : "GET",
        body: post ? "/pause" : undefined,
        headers: {
          origin,
          "content-type": "text/plain",
          "X-Steward-Revision": "0",
          ...(month === undefined ? {} : { "X-Steward-Month": month }),
        },
      }),
    );
  try {
    q.receive(opened(12001));
    q.receive(opened(12002));
    q.github.observe({
      issue: 12002,
      delivery: "pending",
      action: "edited",
      updatedAt: "2026-01-01T00:00:00Z",
      assigned: false,
      state: "open",
    });
    eq((await (await get()).json()).outcomes, undefined);
    for (
      const month of [
        "",
        "2025-1",
        "2025-13",
        "2025-00",
        "2999-01",
        "2024-02-01",
      ]
    ) eq((await get(month)).status, 400);
    eq((await get("current", true)).status, 400);
    eq(q.mode(), "running");
    const past = (await (await get("2024-02")).json()).outcomes;
    eq(past.start, "2024-02-01T00:00:00.000Z");
    eq(past.until, "2024-03-01T00:00:00.000Z");
    eq(past.firstResponse.eligible, 0);
    const data = await (await get("current")).json();
    eq(data.outcomes.firstResponse.eligible, 1);
    eq(data.outcomes.firstResponse.noReceipt, 1);
    eq(data.outcomes.firstResponse.meanSeconds, null);
    eq(data.outcomes.regression.rate, null);
    eq(data.jobs.length, 1);
    eq(data.jobs[0].issue, 12001);
    granted = false;
    eq((await get("current")).status, 403);
    granted = true;
    q.outcomes.measure = () => {
      throw Error("unavailable");
    };
    const degraded = await (await get("current")).json();
    eq(degraded.outcomes, null);
    eq(degraded.jobs.length, 1);
  } finally {
    q.close();
  }
});
