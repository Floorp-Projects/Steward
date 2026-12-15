import { deferOpening } from "./testing/manual_intake.ts";
import { reviewIntake } from "./review_intake.ts";
import { readReviewedIssue } from "./github_reader.ts";
import { snapshot } from "./controls.ts";
import { receiver } from "./github.ts";
import {
  type OpeningDecision,
  type OpeningOptions,
  type OpeningSubject,
  reconcileOpening,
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
    check(q.github.referrals.pending()[0].issue === privateIssue);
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
    options.classify = (s) => Promise.resolve(decide(s, "normal"));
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

Deno.test("別接続で同じ新着を分類せず、手動の通常判定より調査中の機密判定・手動隔離を優先", async () => {
  const file = path(), a = new Queue(file), b = new Queue(file);
  try {
    for (const issue of [1, 2]) {
      a.github.observe(notice(issue));
      const options = policy(), other = policy();
      const ready = Promise.withResolvers<OpeningSubject>();
      const verdict = Promise.withResolvers<OpeningDecision>();
      const steps: number[] = [];
      let reads = 0, calls = 0, reservation = "";
      options.classify = (subject, _, ref) => {
        check(
          Object.isFrozen(ref) &&
            (!reservation || reservation === ref.reservation),
        );
        reservation = ref.reservation;
        steps.push(ref.step);
        if (ref.step === 1) return Promise.resolve(decide(subject));
        ready.resolve(subject);
        return verdict.promise;
      };
      const read = other.request;
      other.request = (url, options) => {
        reads++;
        return read(url, options);
      };
      other.classify = (subject) => {
        calls++;
        return Promise.resolve(decide(subject));
      };
      const first = run(a, options);
      const subject = await ready.promise;
      check((await run(b, other)).held === 1 && reads === 0 && calls === 0);
      check(b.github.confirm(issue, 1, "normal", metadata(issue)) === "stale");
      check(!b.get(issue) && !b.outbox.pending().length);
      if (issue === 2) {
        check(b.github.confirm(issue, 1, "security") === "security");
      }
      verdict.resolve(decide(subject, issue === 1 ? "security" : "normal"));
      const result = await first;
      check(steps.join() === "1,2" && result.queued === 0);
      check(b.get(issue)?.hold === "security" && !a.outbox.pending().length);
      check(!a.github.openingClaims.get(issue));
    }
  } finally {
    a.close();
    b.close();
    Deno.removeSync(file);
  }
});

Deno.test("タイムアウト後の機密判定は非公開で残し、再起動時に通常の再分類をせず隔離", async () => {
  const file = path(), a = new Queue(file);
  let b = new Queue(file);
  try {
    a.github.observe(notice(1));
    const options = policy(), late = Promise.withResolvers<OpeningDecision>();
    let subject!: OpeningSubject;
    options.timeoutMs = 60;
    options.classify = (s, _, ref) => {
      subject = s;
      return ref.step === 1 ? Promise.resolve(decide(s)) : late.promise;
    };
    check((await run(a, options)).held === 1);
    const held = b.github.openingClaims.get(1)!;
    check(held.step === 2 && held.phase === "checking");
    let calls = 0;
    const other = policy();
    other.classify = (s) => {
      calls++;
      return Promise.resolve(decide(s));
    };
    check((await run(b, other)).held === 1 && calls === 0);
    check(b.github.confirm(1, 1, "normal", metadata(1)) === "stale");
    b.requestMode("emergency");
    late.resolve(decide(subject, "security"));
    await late.promise;
    check(b.github.openingClaims.get(1)?.phase === "security");
    check(!b.get(1) && !b.outbox.pending().length);
    b.close();
    b = new Queue(file);
    b.requestMode("running");
    check(b.github.confirm(1, 1, "normal", metadata(1)) === "stale");
    check((await run(b, other)).isolated === 1 && calls === 0);
    check(b.get(1)?.hold === "security" && !b.outbox.pending().length);
    check(b.github.privateHandoffs()[0].record === 1001);
    check(
      !JSON.stringify(snapshot(b, { id: "viewer", grants: ["view"] })).includes(
        held.reservation,
      ),
    );
  } finally {
    a.close();
    b.close();
    Deno.removeSync(file);
  }
});

Deno.test("分類依頼前の中断は期限後に再予約し、依頼中の中断は同じ照合番号・段階の確証を待つ", async () => {
  for (const mode of ["reading", "absent", "normal", "security"]) {
    const file = path(), db = new DatabaseSync(file);
    let q = new Queue(file);
    try {
      q.github.observe(notice(1));
      const opening = q.github.openings(1)[0];
      const store = q.github.openingClaims, modeRevision = q.modeRevision();
      const reservation = store.reserve(
        opening,
        authority,
        modeRevision,
        Date.now() + 30000,
      )!;
      const subject = { ...opening, author: "User" as const };
      if (mode !== "reading") {
        check(store.begin(subject, reservation, modeRevision)?.step === 1);
      }
      q.close();
      q = new Queue(file);
      let lookups = 0, calls = 0;
      const options = policy();
      options.classify = (s, _, ref) => {
        check(ref.reservation !== reservation);
        calls++;
        return Promise.resolve(decide(s));
      };
      options.lookup = () => {
        lookups++;
        return Promise.resolve(null);
      };
      check((await run(q, options)).held === 1 && lookups === 0 && calls === 0);
      db.prepare("UPDATE github_opening_claims SET expires=0 WHERE issue=1")
        .run();
      if (mode === "reading") {
        check((await run(q, options)).queued === 1 && !lookups);
        continue;
      }
      check((await run(q, options)).held === 1 && !calls);
      for (
        const mismatch of [{ reservation: crypto.randomUUID() }, { step: 2 }, {
          authority: "other",
        }]
      ) {
        options.lookup = (_, __, ref) =>
          Promise.resolve({
            ...ref,
            authority,
            state: "never-started",
            ...mismatch,
          });
        check((await run(q, options)).held === 1 && !calls);
      }
      options.lookup = (s, _, ref) =>
        Promise.resolve({
          ...ref,
          authority,
          state: "decided",
          decision: { ...decide(s), issue: 2 },
        });
      check((await run(q, options)).held === 1 && !calls);
      check(q.github.confirm(1, 1, "normal", metadata(1)) === "stale");
      options.lookup = (s, _, ref) => {
        check(
          ref.reservation === reservation && ref.step === 1 && s.issue === 1,
        );
        return Promise.resolve(
          mode === "absent" ? { ...ref, authority, state: "never-started" } : {
            ...ref,
            authority,
            state: "decided",
            decision: decide(s, mode === "normal" ? "normal" : "security"),
          },
        );
      };
      const result = await run(q, options);
      if (mode === "security") {
        check(result.isolated === 1 && !calls && !q.outbox.pending().length);
      } else {
        check(
          result.queued === 1 && Number(calls) === 2 &&
            q.outbox.pending().length === 3,
        );
      }
      check(!q.github.openingClaims.get(1));
    } finally {
      db.close();
      q.close();
      Deno.removeSync(file);
    }
  }
});

Deno.test("分類の応答消失後に編集が届いても、同じ旧版を照合するまで通常の受付を保留", async () => {
  for (const security of [true, false]) {
    const q = new Queue(), options = policy();
    try {
      q.github.observe(notice(1));
      options.classify = () => Promise.reject(Error("lost response"));
      check((await run(q, options)).held === 1);
      q.github.observe({ ...notice(1), action: "edited", delivery: "edit" });
      check(q.github.confirm(1, 2, "normal", metadata(1)) === "stale");
      options.lookup = (s, _, ref) => {
        check(s.revision === 1);
        return Promise.resolve({
          ...ref,
          authority,
          state: "decided",
          decision: decide(s, security ? "security" : "normal"),
        });
      };
      check(
        await reconcileOpening(q, 1, options, new AbortController().signal),
      );
      check(!q.get(1) && !q.outbox.pending().length);
      if (security) {
        check(q.github.confirm(1, 2, "normal", metadata(1)) === "stale");
        check(q.github.confirm(1, 2, "security") === "security");
        const [handoff] = q.github.privateHandoffs();
        check(
          handoff.issue === 1 && handoff.revision === 1 &&
            handoff.record === 1001,
        );
        check(!q.outbox.pending().length);
      } else check(q.github.confirm(1, 2, "normal", metadata(1)) === "queued");
    } finally {
      q.close();
    }
  }
});

Deno.test("分類の照合が期限を超えたときは未着の返答でも再分類せず元の予約を維持する", async () => {
  const q = new Queue(), options = policy();
  try {
    q.github.observe(notice(1));
    options.classify = () => Promise.reject(Error("lost"));
    check((await run(q, options)).held === 1);
    const original = q.github.openingClaims.get(1);
    check(original?.phase === "checking");
    options.timeoutMs = 25;
    let reads = 0;
    options.lookup = (_, __, ref) => {
      reads++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return Promise.resolve({ ...ref, authority, state: "never-started" });
    };
    check((await run(q, options)).held === 1 && reads === 1);
    check(q.github.openingClaims.get(1)?.reservation === original.reservation);
    check(q.github.openingClaims.get(1)?.phase === "checking");
    check(q.github.confirm(1, 1, "normal", metadata(1)) === "stale");
    check(!q.get(1) && !q.outbox.pending().length);
    const retry = policy();
    retry.lookup = (_, __, ref) =>
      Promise.resolve({ ...ref, authority, state: "never-started" });
    check((await run(q, retry)).queued === 1);
  } finally {
    q.close();
  }
});

Deno.test("空の返答・不一致・照合停止では未確定の分類を破棄せず、確証なしに次の分類を開始しない", async () => {
  for (
    const result of [null, {
      ...decide({ ...metadata(1), repo: REPO, revision: 1 }),
      authority: "other",
    }]
  ) {
    const q = new Queue(), options = policy();
    try {
      q.github.observe(notice(1));
      options.classify = () => Promise.resolve(result);
      check((await run(q, options)).held === 1);
      check((await run(q, policy())).held === 1);
      check(q.github.confirm(1, 1, "normal", metadata(1)) === "stale");
      const stop = new AbortController();
      options.lookup = () => {
        stop.abort();
        return new Promise(() => {});
      };
      check(!await reconcileOpening(q, 1, options, stop.signal));
      check(q.github.openingClaims.get(1)?.phase === "checking");
      check(!q.get(1) && !q.outbox.pending().length);
    } finally {
      q.close();
    }
  }
});

Deno.test("一覧が先着しても同一の新着だけを初回と確定前に照合し、古い一覧の確認は拒否する", async () => {
  const file = path();
  let q = new Queue(file);
  try {
    q.github.stageBacklog([
      metadata(1),
      metadata(2, true),
      metadata(3),
      metadata(4),
    ]);
    check(q.github.observe(notice(1)));
    check(!q.github.observe({ ...notice(1), delivery: "retry" }));
    q.github.observe(notice(2));
    q.github.observe({ ...notice(3), updatedAt: "2026-12-10T00:09:59Z" });
    q.github.observe({ ...notice(4), action: "edited", delivery: "edit" });
    q.github.observe(notice(4));
    q.close();
    q = new Queue(file);
    check(q.github.confirm(1, 1, "normal", metadata(1)) === "stale");
    const reads: number[] = [];
    const result = await run(q, {
      ...policy(),
      classify: (s) => {
        reads.push(s.issue);
        return Promise.resolve(decide(s));
      },
    });
    check(
      result.queued === 1 && reads.join() === "1,1" && q.get(1)?.backlog === 0,
    );
    check(!q.get(2) && !q.get(3) && !q.get(4));
    check(!(await run(q, policy())).queued);
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("共通形式では各読取元が個別に安定しても原文違いと本文なしを承認せず、機密判定は残す", async () => {
  const read = (body: string): typeof fetch => () =>
    Promise.resolve(
      Response.json({
        ...item(1),
        title: "synthetic",
        body,
        user: { type: "User", id: 42 },
      }),
    );
  const { contentDigest } = await readReviewedIssue(
    1,
    new AbortController().signal,
    read("A"),
  );
  for (const kind of ["same", "different", "metadata", "security"]) {
    const q = new Queue();
    try {
      q.github.observe(notice(1));
      const options = { ...policy(), reportFormat: "manual-v1" as const };
      if (kind !== "metadata") {
        options.request = read(kind === "same" ? "A" : "B");
      }
      options.classify = (s) =>
        Promise.resolve({
          ...decide(s, kind === "security" ? "security" : "normal"),
          contentDigest,
        });
      const counts = await run(q, options);
      check(
        kind === "same"
          ? counts.queued === 1
          : kind === "security"
          ? counts.isolated === 1
          : counts.held === 1 && !q.get(1) && !q.outbox.pending().length,
      );
    } finally {
      q.close();
    }
  }
});

Deno.test("巡回再起動後は編集前の消失応答だけを照合し、新版を自動受付しない", async () => {
  for (const verdict of ["normal", "security"] as const) {
    const file = path(), options = policy();
    let q = new Queue(file);
    try {
      q.github.observe(notice(1));
      options.classify = () => Promise.reject(Error("lost"));
      check((await run(q, options)).held === 1);
      const prior = q.github.openingClaims.get(1)!;
      q.github.observe({ ...notice(1), action: "edited", delivery: "edit" });
      q.github.observe(notice(2));
      q.close();
      q = new Queue(file);
      let posts = 0, reads = 0;
      options.limit = 1;
      options.request = () => {
        reads++;
        return Promise.reject(Error("unexpected"));
      };
      options.classify = () => {
        posts++;
        return Promise.reject(Error("unexpected"));
      };
      options.lookup = () => Promise.resolve(null);
      const missing = await run(q, options);
      check(
        missing.held === 1 && missing.next === 1 &&
          q.github.openingClaims.get(1)?.phase === "checking",
      );
      check(
        (await run(q, { ...policy(), limit: 1, after: missing.next }))
              .queued === 1 && q.get(2),
      );
      check(q.github.confirm(1, 2, "normal", metadata(1)) === "stale");
      const seen: string[] = [];
      options.lookup = (s, _, ref) => {
        seen.push([s.issue, s.revision, ref.reservation, ref.step].join("/"));
        return Promise.resolve({
          ...ref,
          authority,
          state: "decided",
          decision: decide(s, verdict),
        });
      };
      check((await run(q, { ...options, authority: "different" })).held === 0);
      check((await run(q, options)).held === 1);
      check(
        seen.join() === [1, 1, prior.reservation, prior.step].join("/") &&
          reads === 0 && posts === 0 && !q.get(1),
      );
      check((await run(q, options)).held === 0);
      if (verdict === "security") {
        check(q.github.confirm(1, 2, "normal", metadata(1)) === "stale");
        check(
          q.github.confirm(1, 2, "security") === "security" &&
            q.github.privateHandoffs()[0].revision === 1,
        );
      } else check(q.github.confirm(1, 2, "normal", metadata(1)) === "queued");
    } finally {
      q.close();
      Deno.removeSync(file);
    }
  }
});

Deno.test("照合で明示された判定不能は同じ巡回で再依頼せず、完全な記録だけ手動確認に戻す", async () => {
  for (const edited of [false, true]) {
    const q = new Queue(), options = policy();
    try {
      q.github.observe(notice(1));
      options.classify = () => Promise.reject(Error("lost"));
      check((await run(q, options)).held === 1);
      if (edited) {
        q.github.observe({ ...notice(1), action: "edited", delivery: "edit" });
      }
      let requests = 0;
      options.classify = (s) => {
        requests++;
        return Promise.resolve(decide(s));
      };
      for (const complete of [false, true]) {
        options.lookup = (s, _, ref) =>
          Promise.resolve({
            ...ref,
            authority,
            state: "decided",
            decision: { ...decide(s, "unknown"), record: complete ? 1001 : 0 },
          });
        check(
          (await run(q, options)).held === 1 && requests === 0 && !q.get(1) &&
            !q.outbox.pending().length,
        );
        check(
          q.github.confirm(1, edited ? 2 : 1, "normal", metadata(1)) ===
            (complete ? "queued" : "stale"),
        );
      }
    } finally {
      q.close();
    }
  }
});
Deno.test("明示的な判定不能は再起動後も同じ版を再依頼せず、他の新着と手動確認は進む", async () => {
  for (const step of [1, 2]) {
    for (const lost of [false, true]) {
      const file = path();
      let q = new Queue(file);
      try {
        q.github.observe(notice(1));
        const options = policy();
        let calls = 0;
        options.classify = (s) => {
          calls++;
          if (calls === step && lost) return Promise.reject(Error("lost"));
          return Promise.resolve(
            decide(s, calls === step ? "unknown" : "normal"),
          );
        };
        check((await run(q, options)).held === 1 && calls === step);
        if (lost) {
          options.lookup = (s, _, ref) =>
            Promise.resolve({
              ...ref,
              authority,
              state: "decided",
              decision: decide(s, "unknown"),
            });
          check((await run(q, options)).held === 1 && calls === step);
        }
        q.close();
        q = new Queue(file);
        q.github.observe(notice(2));
        const list = await reviewIntake(q, ["list"], () => {
          throw Error("Unexpected network");
        });
        check(
          list.ok && "pending" in list &&
            list.pending?.[0].manualReview === true &&
            !list.pending[1].manualReview &&
            !JSON.stringify(list).includes(authority),
        );
        const again = policy(), reads: number[] = [], posts: number[] = [];
        again.request = (r) => {
          reads.push(idOf(r));
          return Promise.resolve(Response.json(item(idOf(r))));
        };
        again.classify = (s) => {
          posts.push(s.issue);
          return Promise.resolve(decide(s));
        };
        const result = await run(q, again);
        check(
          result.queued === 1 && result.held === 1 && reads.join() === "2,2" &&
            posts.join() === "2,2",
        );
        check(!q.get(1) && !q.outbox.pending().some((row) => row.issue === 1));
        check(q.github.confirm(1, 1, "normal", metadata(1)) === "queued");
        check(q.audits().at(-1)?.actor === "local/intake");
      } finally {
        q.close();
        Deno.removeSync(file);
      }
    }
  }
});
Deno.test("手動確認の記録が残らなければ元の分類予約を維持し、再起動後も照合のみ行う", async () => {
  const file = path();
  let q = new Queue(file);
  const db = new DatabaseSync(file);
  try {
    q.github.observe(notice(1));
    db.exec(
      "CREATE TRIGGER skip_manual BEFORE INSERT ON github_opening_manual BEGIN SELECT RAISE(IGNORE); END",
    );
    const options = policy();
    let requests = 0;
    options.classify = (s) => {
      requests++;
      return Promise.resolve(decide(s, "unknown"));
    };
    check((await run(q, options)).held === 1);
    const prior = q.github.openingClaims.get(1);
    check(prior?.phase === "checking");
    check(q.github.confirm(1, 1, "normal", metadata(1)) === "stale");
    db.exec("DROP TRIGGER skip_manual");
    q.close();
    q = new Queue(file);
    let lookups = 0;
    options.lookup = (s, _, ref) => {
      check(ref.reservation === prior.reservation && ref.step === prior.step);
      lookups++;
      return Promise.resolve({
        ...ref,
        authority,
        state: "decided",
        decision: decide(s, "unknown"),
      });
    };
    for (let i = 0; i < 2; i++) check((await run(q, options)).held === 1);
    check(lookups === 1 && requests === 1 && !q.outbox.pending().length);
    check(q.github.confirm(1, 1, "security") === "security");
    check(!db.prepare("SELECT 1 FROM github_opening_manual").get());
  } finally {
    db.close();
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("手動確認は巡回の処理枠を消費せず、再起動後も応答照合と新着を順に処理する", async () => {
  const file = path();
  let q = new Queue(file);
  try {
    q.github.observe(notice(120));
    const options = policy();
    options.classify = () => Promise.reject(Error("lost"));
    check((await run(q, options)).held === 1);
    q.github.observe({ ...notice(120), action: "edited", delivery: "changed" });
    for (let i = 1; i <= 110; i++) deferOpening(q, i);
    deferOpening(q, 130);
    deferOpening(q, 150);
    q.github.observe(notice(140));
    const seen: string[] = [];
    options.limit = 1;
    options.lookup = (s, _, ref) => {
      seen.push("lookup" + s.issue);
      return Promise.resolve({
        ...ref,
        authority,
        state: "decided",
        decision: decide(s),
      });
    };
    options.classify = (s) => {
      seen.push("post" + s.issue);
      return Promise.resolve(decide(s));
    };
    const first = await run(q, options);
    check(
      first.next === 120 && first.held === 111 && seen.join() === "lookup120",
    );
    q.close();
    q = new Queue(file);
    const second = await run(q, { ...options, after: first.next });
    check(second.next === 140 && second.held === 1 && second.queued === 1);
    const end = await run(q, { ...options, after: second.next });
    check(end.next === null && end.held === 1);
    check(seen.join() === "lookup120,post140,post140");
    check(q.github.manualIntakeCount() === 112 && !q.get(120));
    check((await run(q, options)).next === null);
    check(q.github.confirm(1, 1, "security") === "security");
    check(q.github.manualIntakeCount() === 111);
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});
