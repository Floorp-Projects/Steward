import { deferOpening } from "./testing/manual_intake.ts";
import { initializeReceiver, openReceiver } from "./receiver_store.ts";
import { snapshotDigest } from "./snapshot_digest.ts";
import { Queue, REPO } from "./queue.ts";
import { DatabaseSync } from "node:sqlite";
import { reviewIntake, runReview } from "./review_intake.ts";

function check(ok: boolean) {
  if (!ok) throw Error("Unexpected intake result");
}
const opened = {
  issue: 7,
  action: "opened",
  delivery: "fixture-only",
  state: "open",
  assigned: false,
  updatedAt: "2026-12-10T12:00:00Z",
} as const;
function current(patch: object = {}) {
  return Promise.resolve(Response.json({
    number: opened.issue,
    repository_url: "https://api.github.com/repos/" + REPO,
    state: "open",
    assignees: [],
    updated_at: opened.updatedAt,
    title: "fixture-only",
    user: { id: 123, type: "User", login: "fixture-only" },
    body: "fixture-only",
    ...patch,
  }));
}
const offline: typeof fetch = () => {
  throw Error("Unexpected HTTP");
};

Deno.test("一覧は Issue 番号順に 100 件まで、隔離は確認した版だけをオフラインで処理", async () => {
  const q = new Queue();
  try {
    for (let issue = 101; issue > 0; issue--) {
      q.github.observe({ ...opened, issue, delivery: "fixture-only-" + issue });
    }
    const first = await reviewIntake(q, ["list"], offline);
    if (!first.ok || !("pending" in first) || !first.pending) {
      throw Error("Expected list");
    }
    check(first.pending.length === 100 && first.next === 100);
    check(
      first.pending[0].issue === 1 &&
        !JSON.stringify(first).includes("fixture-only"),
    );
    const last = await reviewIntake(q, ["list", "100"], offline);
    if (!last.ok || !("pending" in last) || !last.pending) {
      throw Error("Expected last page");
    }
    check(
      last.pending.length === 1 && last.pending[0].issue === 101 &&
        last.next === null,
    );
    const revision = last.pending[0].revision;
    const stale = await reviewIntake(q, [
      "quarantine",
      "101",
      String(revision + 1),
    ], offline);
    check(!stale.ok && stale.error === "stale");
    const secured = await reviewIntake(q, [
      "quarantine",
      "101",
      String(revision),
    ], offline);
    check(secured.ok && "result" in secured && secured.result === "security");
    check(q.get(101)?.hold === "security" && !q.github.get(101));
    check(q.outbox.pending().length === 0);
  } finally {
    q.close();
  }
});

Deno.test("確認時は未確定のまま、承認時に現況を再取得し全項目を比較する", async () => {
  const q = new Queue();
  try {
    q.github.observe(opened);
    let calls = 0;
    const request: typeof fetch = () => {
      calls++;
      return current();
    };
    const review = await reviewIntake(q, ["inspect", "7"], request);
    if (!review.ok || !("ref" in review)) {
      throw Error("Expected comparison reference");
    }
    check(!JSON.stringify(review).includes("fixture-only") && !q.get(7));
    for (
      const patch of [
        { number: 8 },
        { state: "closed" },
        { assignees: [{ id: 31 }] },
        { user: { id: 123, type: "Bot" } },
        { user: { id: 124, type: "User" } },
        { title: "updated" },
        { body: "changed" },
        { body: null },
        { updated_at: "2026-12-10T12:00:01Z" },
        { updated_at: "2026-12-10T11:59:59Z" },
      ]
    ) {
      const result = await reviewIntake(
        q,
        ["accept", review.ref],
        () => current(patch),
      );
      check(!result.ok && result.error === "stale" && !q.get(7));
    }
    const accepted = await reviewIntake(q, ["accept", review.ref], request);
    check(accepted.ok && "result" in accepted && accepted.result === "queued");
    check(q.get(7)?.stage === "queued" && calls === 2);
    const again = await reviewIntake(q, ["accept", review.ref], offline);
    check(!again.ok && again.error === "stale");
  } finally {
    q.close();
  }
});

Deno.test("保留より古い現況、GET 中の Webhook 更新、HTTP 失敗では承認しない", async () => {
  const q = new Queue();
  try {
    q.github.observe(opened);
    const old = await reviewIntake(
      q,
      ["inspect", "7"],
      () => current({ updated_at: "2026-12-10T11:59:59Z" }),
    );
    check(!old.ok && old.error === "stale");
    const unavailable = await reviewIntake(
      q,
      ["inspect", "7"],
      () => Promise.resolve(new Response("fixture-only", { status: 503 })),
    );
    check(
      !unavailable.ok && unavailable.error === "github" &&
        unavailable.status === 503,
    );
    check(!JSON.stringify(unavailable).includes("fixture-only"));
    const inspected = await reviewIntake(q, ["inspect", "7"], () => current());
    if (!inspected.ok || !("ref" in inspected)) {
      throw Error("Expected reference");
    }
    const result = await reviewIntake(q, ["accept", inspected.ref], () => {
      q.github.observe({
        ...opened,
        action: "edited",
        delivery: "new",
        updatedAt: "2026-12-10T12:00:01Z",
      });
      return current();
    });
    check(!result.ok && result.error === "stale");
    const retry = await reviewIntake(q, ["accept", inspected.ref], offline);
    check(!retry.ok && retry.error === "stale");
    check(!!q.github.get(7) && !q.get(7));
  } finally {
    q.close();
  }
});

Deno.test("担当済み・閉鎖済みの最新状態を承認しても着手しない", async () => {
  for (const expected of ["assigned", "closed"]) {
    const q = new Queue();
    try {
      q.github.observe(opened);
      const request = () =>
        current({
          updated_at: "2026-12-10T12:00:01Z",
          ...(expected === "assigned"
            ? { assignees: [{ id: 31 }] }
            : { state: "closed" }),
        });
      const result = await reviewIntake(q, ["inspect", "7"], request);
      if (!result.ok || !("ref" in result)) throw Error("Expected reference");
      const reviewed = await reviewIntake(q, ["accept", result.ref], request);
      check(
        reviewed.ok && "result" in reviewed && reviewed.result === expected,
      );
      check(!q.github.get(7) && !q.claim());
    } finally {
      q.close();
    }
  }
});

Deno.test("引数の誤りや欠落では通信も書込みも行わず、入力を例外に含めない", async () => {
  const q = new Queue();
  try {
    q.github.observe(opened);
    for (
      const args of [
        [],
        ["unknown"],
        ["inspect", "0"],
        ["inspect", "07"],
        ["list", "-1"],
        ["accept", "fixture-only"],
        ["accept", "7/1/open/unassigned/2026-12-10T12:00:00Z/User"],
        ["accept", "7/1/open/unassigned/2026-02-30T00:00:00Z/User"],
        ["quarantine", "7"],
        ["quarantine", "7", "0"],
        ["list", "1", "2"],
      ]
    ) {
      const result = await reviewIntake(q, args, offline);
      check(
        !result.ok && result.error === "usage" &&
          !JSON.stringify(result).includes("fixture-only"),
      );
    }
    check(!!q.github.get(7) && !q.get(7));
  } finally {
    q.close();
  }
});

Deno.test("CLI は既存の Steward DB だけを対象にし、別の DB を初期化しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" }), path = dir + "/db.sqlite";
  try {
    const missing = await runReview(["list"], path);
    check(!missing.ok && missing.error === "database");
    check([...Deno.readDirSync(dir)].length === 0);
    const other = new DatabaseSync(path);
    try {
      other.exec("CREATE TABLE other(id INTEGER)");
    } finally {
      other.close();
    }
    const wrong = await runReview(["list"], path);
    check(!wrong.ok && wrong.error === "database");
    const after = new DatabaseSync(path, { readOnly: true });
    try {
      check(
        after.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
          .length === 1,
      );
    } finally {
      after.close();
    }
    Deno.removeSync(path);
    const q = new Queue(path);
    try {
      q.github.observe(opened);
    } finally {
      q.close();
    }
    const accepted = await runReview(["quarantine", "7", "1"], path);
    check(
      accepted.ok && "result" in accepted && accepted.result === "security",
    );
    const verify = new Queue(path);
    try {
      check(verify.get(7)?.hold === "security");
    } finally {
      verify.close();
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("担当者の順番に依存せず交代を検出し、不完全な原本を承認しない", async () => {
  const q = new Queue();
  try {
    q.github.observe({ ...opened, assigned: true });
    const read = (...ids: number[]) => () =>
      current({ assignees: ids.map((id) => ({ id })) });
    const seen = await reviewIntake(q, ["inspect", "7"], read(8, 9));
    if (!seen.ok || !("ref" in seen)) throw Error("Expected reference");
    for (
      const patch of [
        { title: undefined },
        { body: undefined },
        { user: { type: "User" } },
        { assignees: [{}] },
        { assignees: [{ id: 8 }, { id: 8 }] },
        { assignee: { id: 1 } },
      ]
    ) {
      const result = await reviewIntake(
        q,
        ["accept", seen.ref],
        () => current(patch),
      );
      check(
        !result.ok && result.error === "github" &&
          result.code === "invalid_response",
      );
    }
    const changed = await reviewIntake(q, ["accept", seen.ref], read(8, 10));
    check(!changed.ok && changed.error === "stale");
    check((await reviewIntake(q, ["accept", seen.ref], read(9, 8))).ok);
  } finally {
    q.close();
  }
});
Deno.test("事前に終了を記録していない案件も確認から承認までの再終了で旧参照を拒否する", async () => {
  const q = new Queue();
  try {
    q.github.observe(opened);
    const read = (closed_at: string | null) => () =>
      current({
        state: "closed",
        updated_at: "2026-12-10T12:00:05Z",
        closed_at,
      });
    const initial = await reviewIntake(
      q,
      ["inspect", "7"],
      read("2026-12-10T12:00:01Z"),
    );
    if (!initial.ok || !("ref" in initial)) throw Error("Expected inspect");
    for (const value of [null, "2026-12-10T12:00:04Z"]) {
      const result = await reviewIntake(
        q,
        ["accept", initial.ref],
        read(value),
      );
      check(!result.ok && result.error === "stale");
      check(!!q.github.get(7) && !q.get(7));
    }
    const exact = await reviewIntake(
      q,
      ["accept", initial.ref],
      read("2026-12-10T12:00:01Z"),
    );
    check(exact.ok && "result" in exact && exact.result === "closed");
  } finally {
    q.close();
  }
});
Deno.test("手動確認だけの一覧は受付台帳を更新せず、対象外を数えずページを進める", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/test.sqlite";
  initializeReceiver(path, 7);
  const q = openReceiver(path, 7);
  try {
    for (let n = 1; n <= 101; n++) {
      q.github.observe({ ...opened, issue: n, delivery: "other-" + n });
      const row = deferOpening(q, 1000 + n);
      if (n === 101) {
        q.github.observe({ ...row, action: "edited", delivery: "updated" });
      }
    }
    const result = await reviewIntake(q, ["list-manual"], offline);
    check(
      result.ok && "pending" in result && result.pending?.length === 100 &&
        result.next === 1100,
    );
  } finally {
    q.close();
  }
  try {
    const hash = snapshotDigest(path);
    const last = await runReview(["list-manual", "1100"], path, () => 7);
    check(
      last.ok && "pending" in last && last.pending?.length === 1 &&
        last.next === null && last.pending[0].issue === 1101 &&
        last.pending[0].revision === 2 && last.pending[0].manualReview === true,
    );
    check(!JSON.stringify(last).includes("fixture-classifier"));
    for (const id of [undefined, () => 8]) {
      check(!(await runReview(["list-manual"], path, id)).ok);
    }
    check(!(await runReview(["list-manual", "-2"], path, () => 7)).ok);
    check(snapshotDigest(path) === hash);
  } finally {
    Deno.removeSync(path);
    Deno.removeSync(dir);
  }
});
