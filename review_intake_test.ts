import { Queue, REPO } from "./queue.ts";
import { reviewIntake } from "./review_intake.ts";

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
    user: { type: "User", login: "fixture-only" },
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
        { assignees: [{}] },
        { user: { type: "Bot" } },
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
            ? { assignees: [{}] }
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
