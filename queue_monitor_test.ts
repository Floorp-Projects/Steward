import { initializeReceiver } from "./receiver_store.ts";
import { runReview } from "./review_intake.ts";
import { reviewClosed } from "./review_closed.ts";
import { snapshotDigest } from "./snapshot_digest.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import { opened } from "./demo.ts";
import { watchQueue } from "./queue_monitor.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Expected " + b + " got " + a);
}
function temporary() {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  return {
    path,
    [Symbol.dispose]() {
      Deno.removeSync(path);
    },
  };
}

Deno.test("単独巡回は不正な周期・上限・種別・未初期化の台帳を起動前に拒否", async () => {
  using f = temporary();
  const path = f.path;
  using existing = temporary();
  new Queue(existing.path).close();
  for (
    const args of [
      ["aging", path, "1", "1", "1"],
      ["backlog", path, "1"],
      ["backlog", path + "-missing", "1"],
      ["delivery", existing.path, "1"],
      [
        "openings",
        existing.path,
        "1",
        "https://review.invalid",
        "fixture",
        "10",
      ],
      [
        "openings",
        existing.path,
        "1",
        "https://review.invalid",
        "fixture",
        "10",
        "101",
      ],
      [
        "openings",
        existing.path,
        "1",
        "https://review.invalid",
        "fixture",
        "0",
        "1",
      ],
      [
        "verifiedActive",
        existing.path,
        "1",
        "https://review.invalid",
        "fixture",
        "10",
        "1",
      ],
      [
        "verifiedActive",
        existing.path,
        "1",
        "https://review.invalid/path",
        "fixture",
        "10",
      ],
      [
        "verifiedActive",
        existing.path,
        "1",
        "https://review.invalid",
        "",
        "10",
      ],
      ["aging", existing.path, "2", "1", "101"],
      ["aging", existing.path, "2", "0", "1"],
      ["aging", existing.path, "1", "1"],
      ["aging", existing.path, "1", "1e3", "1"],
      ["backlog", existing.path, "1", "1"],
      ["backlog", existing.path, "2147483648"],
      ["backlog", existing.path, "01"],
    ]
  ) {
    let failed = false;
    try {
      const stop = new AbortController();
      await watchQueue(
        args,
        stop.signal,
        () => stop.abort(),
        () => Promise.reject(Error("unexpected")),
      );
    } catch {
      failed = true;
    }
    eq(failed, true);
    eq(Deno.statSync(path).size, 0);
  }
  await watchQueue(
    ["aging", path, "1", "1", "1"],
    AbortSignal.abort(),
    () => {},
  );
  eq(Deno.statSync(path).size, 0);
});

async function once(args: string[], request: typeof fetch) {
  const stop = new AbortController();
  const watchdog = setTimeout(() => stop.abort(), 3000);
  let result = "";
  try {
    await watchQueue(args, stop.signal, (state) => {
      result = state;
      stop.abort();
    }, request);
    return result;
  } finally {
    clearTimeout(watchdog);
  }
}
Deno.test("既存案件巡回は一時停止と緊急停止では取得せず失敗ページを再起動後に照合する", async () => {
  using f = temporary();
  const q = new Queue(f.path);
  const pages: number[] = [];
  const run = () =>
    once(["backlog", f.path, "1000"], (url, init) => {
      eq(init?.method, "GET");
      eq(init?.credentials, "omit");
      const page = Number(new URL(String(url)).searchParams.get("page"));
      pages.push(page);
      if (pages.length === 2) {
        return Promise.resolve(new Response("private", { status: 503 }));
      }
      return Promise.resolve(
        Response.json(Array.from({ length: page === 1 ? 20 : 1 }, (_, i) => ({
          number: (page - 1) * 20 + i + 1,
          repository_url: "https://api.github.com/repos/" + REPO,
          state: "open",
          updated_at: "2026-01-01T00:00:00Z",
          user: { type: "User" },
          assignees: [],
        }))),
      );
    });
  try {
    for (const mode of ["paused", "emergency"] as const) {
      q.requestMode(mode);
      eq(await run(), "waiting");
    }
    eq(pages.length, 0);
    q.requestMode("running");
    eq(await run(), "processed");
    eq(q.progress.read("backlog")?.position, 2);
    eq(await run(), "unavailable");
    eq(q.progress.read("backlog")?.position, 2);
    eq(await run(), "processed");
    eq(q.progress.read("backlog")?.position, 1);
    eq(await run(), "idle");
    eq(pages.join(), "1,2,2,1");
    eq(q.github.list().length, 21);
    eq(q.claimCandidate(), null);
    eq(q.outbox.pending().length, 0);
  } finally {
    q.close();
  }
});
Deno.test("滞留単独巡回は通信せず未送信予約だけを残し再起動後も同じ通知を増やさない", async () => {
  using f = temporary();
  const q = new Queue(f.path);
  let calls = 0;
  const run = () =>
    once(["aging", f.path, "1000", "600", "1"], () => {
      calls++;
      throw Error("unexpected");
    });
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const peer = new DatabaseSync(f.path);
    try {
      peer.exec(
        "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened'",
      );
    } finally {
      peer.close();
    }
    q.requestMode("paused");
    eq(await run(), "waiting");
    q.requestMode("running");
    eq(await run(), "processed");
    eq(await run(), "processed");
    eq(await run(), "idle");
    eq(calls, 0);
    eq(q.occupied(), false);
    const rows = q.outbox.pending("discord").filter((o) => o.event === "aging");
    eq(rows.map((r) => r.issue).join(), "1,2");
    eq(rows.every((r) => r.tries === 0), true);
  } finally {
    q.close();
  }
});

Deno.test("巡回を終了した後に届く一覧は台帳に反映せず同じページを再取得する", async () => {
  using f = temporary();
  const q = new Queue(f.path);
  const stop = new AbortController(), reply = Promise.withResolvers<Response>();
  const page = () =>
    Response.json([{
      number: 51,
      repository_url: "https://api.github.com/repos/" + REPO,
      state: "open",
      updated_at: "2026-01-01T00:00:00Z",
      user: { type: "User" },
      assignees: [],
    }]);
  const args = ["backlog", f.path, "1000"];
  try {
    let signal: AbortSignal | null | undefined, outputs = 0;
    await watchQueue(args, stop.signal, () => outputs++, (_url, init) => {
      signal = init?.signal;
      stop.abort();
      return reply.promise;
    });
    eq(signal?.aborted, true);
    reply.resolve(page());
    await new Promise((r) => setTimeout(r, 0));
    eq(outputs, 0);
    eq(q.github.get(51), undefined);
    eq(
      await once(args, (url) => {
        eq(new URL(String(url)).searchParams.get("page"), "1");
        return Promise.resolve(page());
      }),
      "processed",
    );
    eq(q.github.get(51)?.revision, 1);
    eq(q.occupied(), false);
  } finally {
    q.close();
  }
});
Deno.test("登録済み台帳の巡回と手動確認は受信先が一致した場合だけ起動する", async () => {
  using f = temporary();
  new Queue(f.path).close();
  const path = f.path;
  eq((await runReview(["list"], path, () => 17)).ok, false);
  initializeReceiver(path, 17, true);
  const digest = snapshotDigest(path);
  let calls = 0;
  const request = () => {
    calls++;
    throw Error("Unexpected lookup");
  };
  for (const installation of [undefined, 18]) {
    const id = installation === undefined ? undefined : () => installation;
    eq((await runReview(["list"], path, id)).ok, false);
    eq((await reviewClosed([path, "list"], request, id)).ok, false);
    const stop = new AbortController();
    let rejected = false;
    try {
      await watchQueue(
        [
          "openings",
          path,
          "1000",
          "https://review.invalid",
          "fixture",
          "50",
          "1",
        ],
        stop.signal,
        () => {
          calls++;
          stop.abort();
        },
        request,
        request,
        installation,
      );
    } catch {
      rejected = true;
    }
    eq(rejected, true);
    eq(snapshotDigest(path), digest);
  }
  eq(calls, 0);
  eq((await runReview(["list"], path, () => 17)).ok, true);
  eq((await reviewClosed([path, "list"], request, () => 17)).ok, true);
  const stop = new AbortController();
  await watchQueue(
    ["openings", path, "1000", "https://review.invalid", "fixture", "50", "1"],
    stop.signal,
    () => {
      calls++;
      stop.abort();
    },
    request,
    request,
    17,
  );
  eq(calls, 1);
});
