import { snapshot } from "./controls.ts";
import { receiver } from "./github.ts";
import {
  type OpeningDecision,
  type OpeningOptions,
  type OpeningSubject,
  reviewOpenings,
} from "./github_openings.ts";
import { Queue, REPO } from "./queue.ts";
import { DatabaseSync } from "node:sqlite";

function check(v: unknown): asserts v {
  if (!v) throw Error("Opening intake mismatch");
}
const updatedAt = "2026-12-10T00:10:00Z";
const authority = "approved-fixture";
const metadata = (issue: number, assigned = false) => ({
  issue,
  state: "open" as const,
  updatedAt,
  author: "User" as const,
  assigned,
});
const notice = (issue: number, assigned = false) => ({
  ...metadata(issue, assigned),
  action: "opened" as const,
  delivery: "opened-" + issue,
});
const item = (issue: number, assigned = false) => ({
  number: issue,
  repository_url: "https://api.github.com/repos/" + REPO,
  state: "open",
  updated_at: updatedAt,
  user: { type: "User" },
  assignees: assigned ? [{}] : [],
});
const decide = (
  subject: OpeningSubject,
  verdict: OpeningDecision["verdict"] = "normal",
): OpeningDecision => ({
  ...subject,
  verdict,
  authority,
  record: subject.issue + 1000,
  contentDigest: "sha256:" + "a".repeat(64),
});
const idOf = (r: Parameters<typeof fetch>[0]) =>
  Number(
    new URL(r instanceof Request ? r.url : String(r)).pathname.split("/").at(
      -1,
    ),
  );
function policy(): OpeningOptions {
  return {
    authority,
    limit: 10,
    timeoutMs: 3000,
    request: (r) => Promise.resolve(Response.json(item(idOf(r)))),
    classify: (subject) => Promise.resolve(decide(subject)),
  };
}
const run = (
  q: Queue,
  options: OpeningOptions,
  signal = new AbortController().signal,
) => reviewOpenings(q, options, signal);
function path() {
  Deno.mkdirSync(".test", { recursive: true });
  return Deno.makeTempFileSync({ dir: ".test" });
}

Deno.test("署名付きの新着を一度だけ分類し、担当済み・機密の疑い・未確定を分けて復旧", async () => {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const file = path();
  let q = new Queue(file);
  async function deliver(issue: number, id: string) {
    const body = new TextEncoder().encode(JSON.stringify({
      action: "opened",
      installation: { id: 3 },
      repository: { full_name: REPO },
      issue: item(issue, issue === 2),
    }));
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, body),
    ).toHex();
    return (await receiver(q, key, 3)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-delivery": id,
          "x-github-event": "issues",
          "x-hub-signature-256": "sha256=" + signature,
        },
      }),
    )).status;
  }
  try {
    const privateIssue = 89123;
    for (const n of [1, 2, privateIssue, 4]) {
      check(await deliver(n, "first-" + n) === 202);
    }
    check(
      await deliver(1, "first-1") === 204 && await deliver(1, "extra") === 204,
    );
    const options = policy(),
      requests: number[] = [],
      classifications: number[] = [];
    options.request = (r, init) => {
      const issue = idOf(r);
      check(init?.method === "GET");
      requests.push(issue);
      return Promise.resolve(Response.json(item(issue, issue === 2)));
    };
    options.classify = (s) => {
      check(
        Object.isFrozen(s) &&
          Object.keys(s).sort().join(",") ===
            "assigned,author,issue,repo,revision,state,updatedAt",
      );
      classifications.push(s.issue);
      return Promise.resolve(
        decide(
          s,
          s.issue === privateIssue
            ? "security"
            : s.issue === 4
            ? "unknown"
            : "normal",
        ),
      );
    };
    const summary = await run(q, options);
    check(
      summary.queued === 1 && summary.assigned === 1 &&
        summary.isolated === 1 && summary.held === 1,
    );
    check(!summary.stopped && summary.next === null);
    check(requests.join() === classifications.join() && requests.length === 6);
    check(q.claimCandidate()?.issue === 1 && q.get(2)?.hold === "assigned");
    check(q.github.get(4)?.revision === 1 && !q.get(4));
    check(q.get(privateIssue)?.hold === "security");
    const [handoff] = q.github.privateHandoffs();
    check(
      handoff.issue === privateIssue && handoff.authority === authority &&
        handoff.record === privateIssue + 1000,
    );
    check(q.outbox.pending().every((o) => o.issue === 1 || o.issue === 2));
    check(
      q.audits().filter((a) => a.actor === "automatic/intake").length === 3,
    );
    const visible = JSON.stringify([
      snapshot(q, { id: "fixture", grants: ["view"] }),
      q.outbox.pending(),
    ]);
    check(
      !visible.includes(String(privateIssue)) && !visible.includes(authority) &&
        !visible.includes("sha256:"),
    );
    q.close();
    q = new Queue(file);
    check(q.github.privateHandoffs()[0].id === handoff.id);
    check(await deliver(privateIssue, "again") === 204);
    check((await run(q, options)).held === 1);
    check(q.github.privateHandoffs().length === 1);
    check(q.github.confirm(4, 1, "normal", metadata(4)) === "queued");
    check(q.audits().at(-1)?.actor === "local/intake");
    check(
      q.history().filter((h) => h.issue === 1 && h.event === "opened")
        .length === 1,
    );
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});

Deno.test("再読取した現況・担当・同一秒の内容変更と判断の帰属を照合し、不一致は手動確認に残す", async () => {
  const changes: Partial<OpeningDecision>[] = [
    { authority: "unconfirmed" },
    { issue: 10 },
    { revision: 2 },
    { assigned: true },
    { record: 0 },
    { record: 2002 },
    { contentDigest: "changed" },
    { contentDigest: "sha256:" + "b".repeat(64) },
    { author: "Bot" },
    { updatedAt: "2026-12-10T00:11:00Z" },
    { verdict: "unknown" },
  ];
  for (const delta of changes) {
    const q = new Queue(), options = policy();
    try {
      q.github.observe(notice(1));
      let calls = 0;
      options.classify = (s) =>
        Promise.resolve({ ...decide(s), ...++calls === 2 ? delta : {} });
      check((await run(q, options)).held === 1 && calls === 2);
      check(
        q.github.get(1)?.revision === 1 && !q.get(1) &&
          !q.outbox.pending().length && !q.audits().length,
      );
    } finally {
      q.close();
    }
  }
  for (
    const change of [
      { number: 2 },
      { state: "closed" },
      { assignees: [{}] },
      { updated_at: "2026-12-10T00:10:02Z" },
      { user: { type: "Bot" } },
      { pull_request: {} },
      { repository_url: "https://wrong.invalid" },
    ]
  ) {
    const q = new Queue(), options = policy();
    try {
      q.github.observe(notice(1));
      let reads = 0;
      options.request = () =>
        Promise.resolve(
          Response.json({ ...item(1), ...++reads === 2 ? change : {} }),
        );
      check((await run(q, options)).held === 1 && reads === 2);
      check(q.github.get(1)?.revision === 1 && !q.get(1));
    } finally {
      q.close();
    }
  }
});

Deno.test("確認後に機密の疑いへ変わった場合は通常扱いを撤回し、他案件と同じ記録IDを流用しない", async () => {
  const q = new Queue(), options = policy();
  try {
    q.github.observe(notice(1));
    q.github.observe(notice(2));
    let calls = 0;
    options.classify = (s) =>
      Promise.resolve(
        ++calls === 1 ? decide(s) : {
          ...decide(s, s.issue === 1 ? "security" : "normal"),
          record: 3000,
        },
      );
    const result = await run(q, options);
    check(result.isolated === 1 && result.held === 1 && !q.claimCandidate());
    check(q.get(1)?.hold === "security" && !q.get(2));
    check(!q.outbox.pending().length && !q.github.privateHandoffs(1, 1).length);
    check(
      (await run(q, policy())).queued === 1 && q.claimCandidate()?.issue === 2,
    );
  } finally {
    q.close();
  }
});

Deno.test("編集・人間の判断・開閉・自己通知・既存案件を自動処理で上書きしない", async () => {
  const q = new Queue(), options = policy();
  try {
    for (const n of [1, 2, 3, 4, 5]) q.github.observe(notice(n));
    q.github.observe({ ...notice(3), action: "reopened", delivery: "reopen" });
    q.github.observe({
      ...notice(4),
      action: "closed",
      state: "closed",
      senderBot: 7,
      delivery: "close",
    });
    q.github.observe({
      ...notice(5),
      action: "edited",
      delivery: "edit-first",
    });
    q.github.stageBacklog([metadata(6)]);
    q.github.observe({
      ...notice(7),
      action: "edited",
      delivery: "before-open",
      updatedAt: "2026-12-10T00:09:00Z",
    });
    q.github.observe(notice(7));
    const reads: number[] = [];
    options.classify = (s) => {
      reads.push(s.issue);
      if (s.issue === 1) {
        q.github.observe({
          ...notice(1),
          action: "assigned",
          assigned: true,
          delivery: "assigned",
        });
      }
      if (s.issue === 2) q.github.confirm(2, 1, "security");
      return Promise.resolve(decide(s));
    };
    const result = await run(q, options);
    check(reads.join() === "1,2" && result.held === 2 && !result.queued);
    check(
      q.github.get(1)?.action === "assigned" &&
        q.github.get(3)?.action === "reopened",
    );
    check(
      q.github.get(4)?.action === "closed" &&
        q.github.get(5)?.action === "edited",
    );
    check(q.get(2)?.hold === "security" && !q.get(7));
    check(q.audits().length === 1 && q.audits()[0].actor === "local/intake");
  } finally {
    q.close();
  }
});

Deno.test("取得不能・期限超過でも後続と次ページを処理し、遅い結果を後から保存しない", async () => {
  const q = new Queue(), options = policy();
  const late = Promise.withResolvers<OpeningDecision>();
  try {
    for (const n of [1, 2, 3, 4, 5]) q.github.observe(notice(n));
    options.limit = 3;
    options.timeoutMs = 50;
    options.request = (r) =>
      idOf(r) === 1
        ? Promise.resolve(new Response(null, { status: 503 }))
        : idOf(r) === 4
        ? new Promise(() => {})
        : Promise.resolve(Response.json(item(idOf(r))));
    options.classify = (s) =>
      s.issue === 2 ? late.promise : Promise.resolve(decide(s));
    const first = await run(q, options);
    check(
      first.next === 3 && first.held === 2 && first.queued === 1 &&
        !first.stopped,
    );
    const second = await run(q, { ...options, after: first.next });
    check(
      second.next === null && second.held === 1 && second.queued === 1 &&
        !second.stopped,
    );
    late.resolve(decide({ ...metadata(2), repo: REPO, revision: 1 }));
    await late.promise;
    check(!q.get(1) && !q.get(2) && !q.get(4));
    check(q.get(3)?.stage === "queued" && q.get(5)?.stage === "queued");
    check((await run(q, policy())).queued === 3);
  } finally {
    q.close();
  }
});

Deno.test("分類処理中の中断・運転世代変更で新たな公開予約を作らない", async () => {
  for (const cause of ["abort", "mode"]) {
    const q = new Queue(), options = policy(), stop = new AbortController();
    try {
      q.github.observe(notice(1));
      q.github.observe(notice(2));
      let calls = 0;
      options.classify = (s) => {
        if (++calls === 2) {
          if (cause === "mode") {
            q.requestMode("emergency");
            q.requestMode("running");
          } else {
            stop.abort();
            return new Promise(() => {});
          }
        }
        return Promise.resolve(decide(s));
      };
      check((await run(q, options, stop.signal)).stopped && calls === 2);
      check(q.github.openings(10).length === 2 && !q.outbox.pending().length);
    } finally {
      q.close();
    }
  }
});

Deno.test("別接続の同時処理でも一度だけ記録し、監査失敗は隔離と引継ぎ参照を一緒に戻す", async () => {
  const file = path(),
    a = new Queue(file),
    b = new Queue(file),
    db = new DatabaseSync(file),
    options = policy();
  try {
    a.github.observe(notice(1));
    const results = await Promise.all([run(a, options), run(b, options)]);
    check(
      results.reduce((n, r) => n + r.queued, 0) === 1 &&
        a.outbox.pending().length === 3,
    );
    a.github.observe(notice(2));
    options.classify = (s) => Promise.resolve(decide(s, "security"));
    db.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    );
    check((await run(a, options)).held === 1 && !b.get(2));
    check(
      b.github.get(2)?.revision === 1 && !a.github.privateHandoffs().length,
    );
    db.exec("DROP TRIGGER refuse");
    check(
      (await run(b, options)).isolated === 1 &&
        a.github.privateHandoffs().length === 1,
    );
    check(a.outbox.pending().length === 3);
  } finally {
    db.close();
    b.close();
    a.close();
    Deno.removeSync(file);
  }
});

Deno.test("停止中や取得元・上限の設定に不備がある場合は自動受付の読取を始めない", async () => {
  const q = new Queue(), options = policy();
  let requests = 0;
  options.request = () => {
    requests++;
    return Promise.resolve(Response.json(item(1)));
  };
  try {
    q.github.observe(notice(1));
    for (
      const change of [{ limit: 0 }, { limit: 101 }, { after: -1 }, {
        timeoutMs: 0,
      }, { authority: "" }]
    ) {
      let rejected = false;
      try {
        await run(q, { ...options, ...change });
      } catch {
        rejected = true;
      }
      check(rejected);
    }
    q.requestMode("paused");
    check((await run(q, options)).stopped);
    q.requestMode("emergency");
    check((await run(q, options)).stopped && requests === 0);
    check(!q.get(1) && q.github.get(1)?.revision === 1);
    q.requestMode("running");
    check((await run(q, options)).queued === 1);
  } finally {
    q.close();
  }
});
