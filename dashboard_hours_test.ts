import { DatabaseSync } from "node:sqlite";
import { dashboardApi } from "./dashboard.ts";
import { Queue } from "./queue.ts";
import type { Principal } from "./controls.ts";

const origin = "https://dashboard.invalid";
const minutes =
  "investigation=12345 review=0 rework=40 supervision=10 research=100 release=20";
function check(v: unknown): asserts v {
  if (!v) throw Error("Weekly dashboard assertion");
}
function client(
  queue: Queue,
  user: Principal = { id: "google/operator", grants: ["view", "hours"] },
) {
  const api = dashboardApi({
    origin,
    queue,
    worker: "supervised",
    identify: () => user,
  });
  return (body?: string, id?: string, revision?: number) => {
    const headers = new Headers({ origin, "Content-Type": "text/plain" });
    if (id) headers.set("X-Steward-Command", id);
    if (revision !== undefined) {
      headers.set("X-Steward-Revision", String(revision));
    }
    return api(
      new Request(origin + "/api", {
        headers,
        method: body ? "POST" : "GET",
        body,
      }),
    );
  };
}
const cmd = "/hours 2026-01-01 " + minutes;
Deno.test("工数の登録・照会は専用権限と閲覧権限を毎回確認し、操作履歴に工数や名前を出さない", async () => {
  const q = new Queue();
  try {
    const user: Principal = {
      id: "google/operator",
      grants: ["view", "hours"],
    };
    const send = client(q, user), id = crypto.randomUUID();
    check((await send(cmd, id, 0)).status === 200);
    const report = await (await send()).json();
    check(
      report.hours.length === 1 && report.hours[0].review === 0 &&
        report.hours[0].investigation === 12345,
    );
    check(
      !JSON.stringify(report.audit).includes("12345") &&
        !JSON.stringify(report.audit).includes(user.id),
    );
    user.grants = ["view", "decision"];
    check((await send(cmd, id, 0)).status === 403);
    check((await send(cmd, crypto.randomUUID(), 0)).status === 403);
    const denied = await send();
    check(!JSON.stringify(await denied.json()).includes("12345"));
    user.grants = ["hours"];
    check(
      (await send()).status === 403 &&
        (await send(cmd, crypto.randomUUID(), 0)).status === 403,
    );
    check(q.hours.weeks().length === 1);
  } finally {
    q.close();
  }
});
Deno.test("週の重複と欠測、緊急停止後の旧画面、未入力と個人情報を拒否", async () => {
  const q = new Queue(), send = client(q);
  try {
    const post = (body: string, rev = q.modeRevision()) =>
      send(body, crypto.randomUUID(), rev).then((r) => r.status);
    check(
      (await send(cmd, undefined, 0)).status === 428 &&
        (await send(cmd, crypto.randomUUID())).status === 428,
    );
    for (
      const body of [
        cmd + " name=synthetic",
        cmd.replace("review=0", "review="),
        cmd.replace("review=0", "release=1"),
        cmd.replace("review=0", "review=1.5"),
        cmd.replace("01-01", "02-30"),
      ]
    ) check(await post(body) === 403);
    check(!q.hours.weeks().length && q.requestMode("emergency"));
    check(await post(cmd) === 409 && q.requestMode("running"));
    check(await post(cmd, 0) === 409 && await post(cmd) === 200);
    check(
      await post(cmd.replace("review=0", "review=1")) === 409 &&
        await post(cmd.replace("01-01", "01-07")) === 409,
    );
    check(
      await post(cmd.replace("01-01", "01-15")) === 200 &&
        q.hours.weeks().length === 2,
    );
  } finally {
    q.close();
  }
});
Deno.test("工数行と操作結果を同時に確定し、障害と再起動を越えた再送を一度だけ反映", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TRIGGER synthetic_crash BEFORE INSERT ON dashboard_commands BEGIN SELECT RAISE(ABORT,'fixture');END",
    );
    const id = crypto.randomUUID(), send = client(q);
    check(
      (await send(cmd, id, 0)).status === 503 && !q.hours.weeks().length &&
        !q.audits().length,
    );
    db.exec("DROP TRIGGER synthetic_crash");
    check((await send(cmd, id, 0)).status === 200);
    q.close();
    q = new Queue(path);
    const again = client(q);
    check((await (await again(undefined, id)).json()).commandResult?.allowed);
    check((await again(cmd, id, 0)).status === 200);
    check((await again(cmd.replace("01-01", "01-08"), id, 0)).status === 409);
    check(q.audits().length === 1 && q.hours.weeks().length === 1);
    check(
      !JSON.stringify(db.prepare("SELECT intent FROM dashboard_commands").all())
        .includes("12345"),
    );
    db.exec("UPDATE weekly_hours SET review=-1");
    check((await (await again()).json()).hours === null);
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});
