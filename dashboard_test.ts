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
    eq(q.mode(), "paused");
    user = { ...admin, grants: ["view"] };
    eq((await api(request("/resume", q.modeRevision()))).status, 403);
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
    worker.start();
    q.github.observe({
      issue,
      delivery: "x",
      action: "edited",
      updatedAt: "2026-12-01T12:00:00Z",
      assigned: false,
      state: "open",
    });
    const pending = snapshot(q, admin);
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
