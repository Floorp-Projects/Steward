import { reviewClosed } from "./review_closed.ts";
import { createHash } from "node:crypto";
import { watchQueue } from "./queue_monitor.ts";
import { monitorServices } from "./service_monitor.ts";
import {
  followupProof,
  reassessClosed,
  type ReassessmentSource,
} from "./github_reassessment.ts";
import { type OpeningDecision, reviewOpenings } from "./github_openings.ts";
import { reviewIntake } from "./review_intake.ts";
import { DatabaseSync } from "node:sqlite";
import { deliverConfigured } from "./delivery.ts";
import { receiver } from "./github.ts";
import { reviewAnswer } from "./github_answers.ts";
import { githubQuestions, publishedQuestion } from "./github_questions.ts";
import { startVerified } from "./github_scheduling.ts";
import { askReporter } from "./issue_events.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error(`Expected ${b}, got ${a}`);
}

const at = "2026-12-01T00:00:00Z",
  posted = "2026-12-01T00:00:01Z",
  replied = "2026-12-01T00:00:02Z",
  edited = "2026-12-01T00:00:03Z";
const api = "https://api.github.com/repos/" + REPO;
const issueUrl = api + "/issues/1";
const reporter = { type: "User", id: 23, login: "synthetic-name" };
const bot = { type: "Bot", id: 88 };
const decision = { classification: "normal", replyTo: 50 } as const;
const current = {
  issue: 1,
  state: "open",
  assigned: false,
  author: "User",
  updatedAt: at,
} as const;

async function fixture(
  q: Queue,
  lost = false,
  review: "manual" | "automatic" | "legacy" = "legacy",
) {
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify", "sign"],
  );
  const issue = {
    number: 1,
    state: "open",
    assignees: [] as object[],
    user: reporter,
    repository_url: api,
    updated_at: at,
    title: "synthetic-title",
    body: "synthetic-report",
  };
  const question = {
    id: 50,
    issue_url: issueUrl,
    user: bot,
    created_at: posted,
    body: "",
  };
  const comment = {
    id: 51,
    issue_url: issueUrl,
    user: reporter,
    created_at: replied,
    updated_at: replied,
    body: "synthetic-answer",
  };
  async function send(
    db: Queue,
    id: string,
    patch: object = {},
    event = "issue_comment",
    tamper = false,
  ) {
    const body = JSON.stringify({
      installation: { id: 7 },
      repository: { full_name: REPO },
      issue,
      sender: reporter,
      ...(event === "issue_comment"
        ? { action: "created", comment }
        : { action: "opened" }),
      ...patch,
    });
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    ).toHex();
    const response = await receiver(db, key, 7)(
      new Request("https://fixture.invalid/hooks/github", {
        method: "POST",
        body: tamper ? body + " " : body,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=" + signature,
          "x-github-delivery": id,
          "x-github-event": event,
        },
      }),
    );
    return response.status;
  }
  let writes = 0;
  const request = async (r: Request) => {
    if (r.url === issueUrl + "/comments" && r.method === "POST") {
      writes++;
      question.body = (await r.json()).body;
      if (lost) throw Error("lost");
      return Response.json(question, { status: 201 });
    }
    eq(r.method, "GET");
    eq(r.credentials, "omit");
    eq(r.redirect, "error");
    if (r.url === issueUrl) return Response.json(issue);
    if (r.url === issueUrl + "/comments?per_page=100") {
      return Response.json([question]);
    }
    if (r.url === api + "/issues/comments/50") return Response.json(question);
    if (r.url === api + "/issues/comments/51") return Response.json(comment);
    throw Error("Unexpected request");
  };
  const manual: typeof fetch = (input, init) =>
    request(new Request(input, init));
  const approved: OpeningDecision = {
    ...current,
    repo: REPO,
    authority: "approval",
    record: 33,
    contentDigest: "sha256:" + "c".repeat(64),
    revision: 1,
    verdict: "normal",
  };
  const publish = (db: Queue) =>
    deliverConfigured(
      db,
      (check) => ({
        question: githubQuestions({
          botId: bot.id,
          request,
          version: () => at,
          canPublish: check,
        }),
      }),
      new AbortController().signal,
      { manual, automatic: () => Promise.resolve(approved) },
    );
  eq(await send(q, "opened", {}, "issues"), 202);
  if (review === "automatic") {
    const result = await reviewOpenings(q, {
      request: manual,
      authority: approved.authority,
      classify: () => Promise.resolve(approved),
      timeoutMs: 500,
      limit: 1,
    }, new AbortController().signal);
    eq(result.queued, 1);
  } else if (review === "manual") {
    const seen = await reviewIntake(q, ["inspect", "1"], manual);
    if (!seen.ok || !("ref" in seen)) throw Error("Expected reference");
    eq((await reviewIntake(q, ["accept", seen.ref], manual)).ok, true);
  } else eq(q.github.confirm(1, 1, "normal", current), "queued");
  const worker = new Worker(q, new MockGVisor());
  eq(askReporter(worker, worker.start()!, "checkpoint", "ja", "steps"), true);
  await publish(q);
  eq(writes, 1);
  issue.updated_at = replied;
  const policy = { botId: bot.id, request, classify: () => decision };
  return {
    send,
    publish,
    policy,
    issue,
    question,
    comment,
    approved,
    writes: () => writes,
  };
}

function disk(name: string, run: (q: Queue, path: string) => Promise<void>) {
  Deno.test(name, async () => {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const q = new Queue(path);
    try {
      await run(q, path);
    } finally {
      q.close();
      try {
        const data = new TextDecoder().decode(Deno.readFileSync(path));
        for (
          const marker of [
            "synthetic-name",
            "synthetic-report",
            "synthetic-title",
            "synthetic-answer",
            "synthetic-error",
            "synthetic-edit",
          ]
        ) {
          eq(data.includes(marker), false);
        }
      } finally {
        Deno.removeSync(path);
      }
    }
  });
}

disk(
  "署名付き本人回答を質問の受領喪失中に保存、再接続後の照合で一度だけ再開し着手。本文と氏名は残さない",
  async (q, path) => {
    const f = await fixture(q, true);
    eq(await f.send(q, "first"), 202);
    eq(await f.send(q, "first"), 204);
    eq(await f.send(q, "repeat"), 204);
    eq(q.github.answers.list().join(), "51");
    eq(await reviewAnswer(q, 51, f.policy), "unconfirmed");
    eq(q.get(1)?.stage, "reporter");
    const other = new Queue(path);
    try {
      await f.publish(other);
      eq(f.writes(), 1);
      const sent = publishedQuestion(other, 1)!;
      eq(other.reporterResponse(1, 51, sent.id), false);
      const results = await Promise.all(
        [q, other].map((db) =>
          reviewAnswer(db, 51, {
            ...f.policy,
            classify(input) {
              eq(input.question, 50);
              eq(input.comment, 51);
              eq(input.attempt, 1);
              eq(input.answer, f.comment.body);
              eq(input.report, f.issue.body);
              return decision;
            },
          })
        ),
      );
      eq(results.sort().join(), "resumed,stale");
      eq(q.github.answers.list().length, 0);
      eq(q.get(1)?.stage, "queued");
      eq(q.github.approvedVersion(1), replied);
      eq(q.history().filter((h) => h.event === "resumed").length, 1);
      const worker = new Worker(other, new MockGVisor());
      const started = await startVerified(other, worker, {
        request: (url, init) => f.policy.request(new Request(url, init)),
        signal: new AbortController().signal,
        quotaAvailable: () => true,
      });
      eq(started.state, "started");
      eq(other.get(1)?.attempt, 2);
      eq(askReporter(worker, other.get(1)!, "next", "en", "version"), true);
      eq(await f.send(other, "old-edit", { action: "edited" }), 204);
      eq(await f.send(other, "older"), 204);
      eq(other.github.answers.list().length, 0);
      eq(await reviewAnswer(other, 51, f.policy), "stale");
    } finally {
      other.close();
    }
  },
);

Deno.test("署名、App、宛先、発言者、発言 ID、本人、PR、配信 ID とイベント種別を照合", async () => {
  const q = new Queue();
  try {
    const { send, issue, comment } = await fixture(q);
    eq(await send(q, "tampered", {}, "issue_comment", true), 401);
    eq(await send(q, "other", { installation: { id: 8 } }), 403);
    eq(await send(q, "missing", { comment: null }), 400);
    // The fixture recorded "opened" for the Issue, not this comment.
    eq(await send(q, "opened"), 409);
    eq(q.github.answers.list().length, 0);
    eq(await send(q, "opened", {}, "issues"), 409);
    const original = { ...issue, updated_at: at };
    eq(await send(q, "opened", { issue: original }, "issues"), 204);
    eq(await send(q, "wrong", { comment, action: "edited" }, "issues"), 400);
    for (
      const part of [
        { id: 0 },
        { id: "51" },
        { id: 1e20 },
        { created_at: edited },
        { updated_at: "invalid" },
        { issue_url: issueUrl + "1" },
      ]
    ) {
      eq(await send(q, "bad", { comment: { ...comment, ...part } }), 400);
    }
    for (
      const patch of [
        { repository: { full_name: "other/repo" } },
        { sender: bot },
        { sender: { ...reporter, id: 22 } },
        { issue: { ...issue, pull_request: {} } },
        { issue: { ...issue, assignees: [{}] } },
        { issue: { ...issue, state: "closed" } },
        { issue: { ...issue, user: bot } },
        { comment: { ...comment, user: bot } },
        { comment: { ...comment, user: { ...reporter, id: 22 } } },
      ]
    ) eq(await send(q, "skip", patch), 204);
    eq(q.github.answers.list().length, 0);
    const observe = q.github.answers.observe.bind(q.github.answers);
    q.github.answers.observe = () => {
      throw Error("synthetic-error");
    };
    eq(await send(q, "retry"), 503);
    q.github.answers.observe = observe;
    eq(await send(q, "retry"), 202);
  } finally {
    q.close();
  }
});

disk(
  "照合不能と一時障害では保留し、回答と質問と Issue の最新状態が一致した場合だけ再開",
  async (q) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    const { policy, question, comment, issue } = f;
    for (
      const change of [
        { botId: 9 },
        { classify: () => null },
        { classify: () => ({ ...decision, replyTo: 49 }) },
        {
          classify: () => {
            throw Error("synthetic-error");
          },
        },
        { request: () => Promise.resolve(new Response(null, { status: 404 })) },
      ]
    ) eq(await reviewAnswer(q, 51, { ...policy, ...change }), "unconfirmed");
    for (
      const [row, patches] of [
        [issue, [
          { state: "closed" },
          { assignees: [{}] },
          { user: { ...reporter, id: 24 } },
          { updated_at: at },
          { number: 2 },
          { repository_url: "other" },
        ]],
        [question, [
          { user: { ...bot, id: 89 } },
          { body: "other" },
          { id: 52 },
          { issue_url: issueUrl + "1" },
        ]],
        [comment, [
          { id: 52 },
          { body: "" },
          { user: bot },
          { user: { ...reporter, id: 24 } },
          { updated_at: edited },
          { issue_url: issueUrl + "1" },
        ]],
      ] as const
    ) {
      const original = { ...row };
      for (const patch of patches) {
        Object.assign(row, patch);
        eq(await reviewAnswer(q, 51, policy), "unconfirmed");
        Object.assign(row, original);
      }
    }
    for (const row of [comment, issue]) {
      const original = row.body;
      eq(
        await reviewAnswer(q, 51, {
          ...policy,
          classify() {
            row.body = "synthetic-edit";
            return decision;
          },
        }),
        "unconfirmed",
      );
      row.body = original;
    }
    eq(q.get(1)?.stage, "reporter");
    eq(await reviewAnswer(q, 51, policy), "resumed");
  },
);

disk(
  "編集・削除・本人以外の編集が回答判定を失効させ、古い通知では復活しない",
  async (q, path) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    const other = new Queue(path);
    try {
      // A same-second edit from the reporter must invalidate the ongoing review.
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          async classify() {
            eq(await f.send(other, "edit", { action: "edited" }), 202);
            return decision;
          },
        }),
        "stale",
      );
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          classify: () => ({ classification: "unrelated" }),
        }),
        "unrelated",
      );
      eq(await f.send(other, "older"), 204);
      eq(q.github.answers.list().length, 0);
      Object.assign(f.comment, { body: "synthetic-edit", updated_at: edited });
      f.issue.updated_at = edited;
      eq(
        await f.send(other, "moderator", { action: "edited", sender: bot }),
        202,
      );
      eq(q.github.answers.list().length, 0);
      eq(await f.send(other, "new-edit", { action: "edited" }), 202);
      eq(
        await f.send(other, "older-edit", {
          action: "edited",
          comment: { ...f.comment, updated_at: replied },
        }),
        204,
      );
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          async classify() {
            eq(
              await f.send(other, "delete", { action: "deleted", sender: bot }),
              202,
            );
            return decision;
          },
        }),
        "stale",
      );
      eq(await f.send(other, "late", { action: "edited" }), 204);
      eq(q.github.answers.list().length, 0);
      eq(q.get(1)?.stage, "reporter");
    } finally {
      other.close();
    }
  },
);

disk(
  "緊急停止と再開、Issue 本文の再分類を別接続で挟むと適用直前でも旧判定を失効",
  async (q, path) => {
    const f = await fixture(q);
    const other = new Queue(path);
    try {
      q.setMode("emergency");
      eq(await f.send(other, "during-stop"), 202);
      eq(q.github.answers.list().length, 0);
      eq(await reviewAnswer(q, 51, f.policy), "stale");
      q.setMode("running");
      const apply = q.reporterResponse.bind(q);
      q.reporterResponse = (...args) => {
        other.setMode("emergency");
        other.setMode("running");
        return apply(...args);
      };
      eq(await reviewAnswer(q, 51, f.policy), "stale");
      q.reporterResponse = apply;
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          async classify() {
            eq(
              await f.send(other, "edit", { action: "edited" }, "issues"),
              202,
            );
            eq(q.github.answers.list().length, 0);
            eq(await f.send(other, "reply-edit", { action: "edited" }), 202);
            eq(
              other.github.confirm(1, other.github.get(1)!.revision, "normal", {
                ...current,
                updatedAt: replied,
              }),
              "held",
            );
            return decision;
          },
        }),
        "stale",
      );
      eq(q.get(1)?.stage, "reporter");
      eq(await reviewAnswer(q, 51, f.policy), "resumed");
    } finally {
      other.close();
    }
  },
);

for (const action of ["edited", "deleted"]) {
  disk(
    "質問の最終 GET 後でも同じ Bot の質問変更通知で旧判定を破棄 " + action,
    async (q, path) => {
      const f = await fixture(q);
      const other = new Queue(path);
      try {
        eq(await f.send(q, "answer"), 202);
        const comment = { ...f.question, updated_at: replied };
        eq(
          await f.send(other, "another", {
            action,
            comment: { ...comment, user: { ...bot, id: 10 } },
          }),
          204,
        );
        let reads = 0;
        const result = await reviewAnswer(q, 51, {
          ...f.policy,
          async request(req) {
            const response = await f.policy.request(req);
            if (req.url === issueUrl && ++reads === 2) {
              eq(await f.send(other, "question", { action, comment }), 202);
            }
            return response;
          },
        });
        eq(result, "stale");
        eq(reads, 2);
        eq(q.get(1)?.stage, "reporter");
        eq(q.github.answers.list().length, 0);
        eq(publishedQuestion(q, 1), undefined);
        await f.publish(q);
        eq(f.writes(), 1);
      } finally {
        other.close();
      }
    },
  );
}

disk(
  "回答の隔離確定中に監査が失敗しても、非公開の引き継ぎ待ちを失わず通常扱いに戻さない",
  async (q, path) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TRIGGER interrupt_review BEFORE INSERT ON audit WHEN NEW.action='classify' BEGIN SELECT RAISE(ABORT,'stop'); END;",
      );
      await reviewAnswer(q, 51, {
        ...f.policy,
        classify: () => ({ classification: "security" }),
      });
      db.exec("DROP TRIGGER interrupt_review");
    } finally {
      db.close();
    }
    const other = new Queue(path);
    try {
      eq(other.get(1)?.hold, "security");
      const pending = other.github.get(1)!;
      eq(pending.action, "answer");
      const [ref] = other.github.referrals.pending();
      eq(ref.issue, 1);
      eq(other.github.confirm(1, pending.revision, "normal"), "stale");
      eq(other.dashboardJobs().length, 0);
      eq(other.outbox.pending().length, 0);
      eq(other.github.confirm(1, pending.revision, "security"), "security");
      eq(other.github.referrals.pending().length, 1);
      eq(other.github.referrals.pending()[0].reference, ref.reference);
    } finally {
      other.close();
    }
  },
);
for (const source of ["issue", "answer"]) {
  disk(
    "機密への再分類で処理中の回答も隔離、画面と未送信の配信から除外 " + source,
    async (q, path) => {
      const f = await fixture(q);
      eq(await f.send(q, "reply"), 202);
      const other = new Queue(path);
      try {
        if (source === "issue") {
          eq(
            await reviewAnswer(q, 51, {
              ...f.policy,
              async classify() {
                eq(
                  await f.send(other, "edit", { action: "edited" }, "issues"),
                  202,
                );
                eq(
                  other.github.confirm(
                    1,
                    other.github.get(1)!.revision,
                    "security",
                  ),
                  "security",
                );
                return decision;
              },
            }),
            "stale",
          );
        } else {
          eq(
            await reviewAnswer(q, 51, {
              ...f.policy,
              classify: () => ({ classification: "security" }),
            }),
            "security",
          );
        }
        eq(q.get(1)?.hold, "security");
        eq(other.github.referrals.pending()[0].issue, 1);
        eq(q.github.answers.list().length, 0);
        eq(q.dashboardJobs().length, 0);
        eq(q.outbox.pending().length, 0);
        eq(await f.send(q, "late", { action: "edited" }), 204);
        eq(await reviewAnswer(q, 51, f.policy), "stale");
      } finally {
        other.close();
      }
    },
  );
}

Deno.test("再起動後も回答の版を復元し、配信予約の記録失敗時は再開と確認済み版をまとめて取り消す", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    q.close();
    q = new Queue(path);
    eq(await f.send(q, "reply"), 204);
    eq(q.github.answers.list().join(), "51");
    q.outbox.reserve = () => {
      throw Error("synthetic-error");
    };
    eq(await reviewAnswer(q, 51, f.policy), "unconfirmed");
    q.close();
    q = new Queue(path);
    eq(q.github.approvedVersion(1), at);
    eq(q.get(1)?.stage, "reporter");
    eq(await reviewAnswer(q, 51, f.policy), "resumed");
    eq(q.history().filter((h) => h.event === "resumed").length, 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
for (const point of ["read", "classify"]) {
  disk(
    "回答取得・判定が中断を無視しても監視終了後に返信を採用しない " + point,
    async (q) => {
      const f = await fixture(q);
      eq(await f.send(q, "shutdown"), 202);
      const stop = new AbortController();
      const late = Promise.withResolvers<void>();
      let expired = false, interrupted = false;
      const timer = setTimeout(() => {
        expired = true;
        late.resolve();
      }, 400);
      const stall = async (signal: AbortSignal) => {
        signal.addEventListener("abort", () => interrupted = true);
        stop.abort();
        await late.promise;
      };
      try {
        eq(
          await reviewAnswer(q, 51, {
            ...f.policy,
            signal: stop.signal,
            request: async (req) => {
              if (point === "read") await stall(req.signal);
              return await f.policy.request(req);
            },
            classify: async (_, s) => {
              if (point === "classify") await stall(s);
              return decision;
            },
          }),
          "stale",
        );
        eq(expired, false);
        eq(interrupted, true);
      } finally {
        clearTimeout(timer);
        late.resolve();
      }
      await new Promise((r) => setTimeout(r, 1));
      eq(q.get(1)?.stage, "reporter");
      eq(q.github.answers.list().join(), "51");
      eq(await reviewAnswer(q, 51, f.policy), "resumed");
    },
  );
}
disk(
  "回答受領で時刻と版が進んでも手動承認の原文と異なる場合は再開前に止まる",
  async (q) => {
    const f = await fixture(q, false, "manual");
    const proof = q.openingProof(1)!;
    eq(await f.send(q, "reply"), 202);
    eq(await reviewAnswer(q, 51, f.policy), "resumed");
    eq(q.openingProof(1)?.revision, proof.revision + 1);
    eq(q.openingProof(1)?.contentDigest, proof.contentDigest);
    eq(q.openingProof(1)?.updatedAt, replied);
    f.issue.body = "edited";
    const result = await startVerified(q, new Worker(q, new MockGVisor()), {
      signal: new AbortController().signal,
      quotaAvailable: () => true,
      request: () => Promise.resolve(Response.json(f.issue)),
    });
    eq(result.state, "held");
  },
);
for (const outcome of ["missing", "changed", "same"]) {
  disk("回答後に自動審査の根拠を引き継ぎ原文を照合 " + outcome, async (q) => {
    const f = await fixture(q, false, "automatic");
    eq(await f.send(q, "reply"), 202);
    eq(await reviewAnswer(q, 51, f.policy), "resumed");
    const result = await startVerified(q, new Worker(q, new MockGVisor()), {
      signal: new AbortController().signal,
      quotaAvailable: () => true,
      request: () => Promise.resolve(Response.json(f.issue)),
      readOpening: outcome === "missing" ? undefined : () =>
        Promise.resolve({
          ...f.approved,
          updatedAt: replied,
          revision: 2,
          contentDigest: outcome === "same"
            ? f.approved.contentDigest
            : "sha256:" + "d".repeat(64),
        }),
    });
    eq(result.state, outcome === "same" ? "started" : "held");
  });
}
async function closedFixture(q: Queue) {
  const f = await fixture(q);
  const issue = { ...f.issue, state: "closed", updated_at: replied };
  eq(await f.send(q, "closed", { action: "closed", issue }, "issues"), 202);
  eq(
    q.github.confirm(1, q.github.get(1)!.revision, "normal", {
      ...current,
      state: "closed",
      updatedAt: replied,
    }),
    "closed",
  );
  const comment = { ...f.comment, created_at: edited, updated_at: edited };
  issue.updated_at = edited;
  const post = (id: string, patch: object = {}) =>
    f.send(q, id, { issue, comment, ...patch });
  return { issue, comment, post };
}

disk(
  "終了後の報告者の追記を一度だけ受け付け、編集と削除を再起動後も反映する",
  async (q, path) => {
    const { post, comment } = await closedFixture(q);
    eq(await post("candidate"), 202);
    eq(await post("candidate"), 204);
    eq(await post("redelivery"), 204);
    eq(q.github.answers.list().length, 0);
    eq(q.get(1)?.hold, "human-closed");
    const peer = new Queue(path);
    try {
      const notices = peer.github.followups.list();
      eq(notices.length, 1);
      eq(notices[0].comment, 51);
      eq(JSON.stringify(notices).includes("synthetic"), false);
      eq(await post("edit", { action: "edited" }), 202);
      eq(peer.github.followups.list()[0].version, 2);
      eq(
        await post("moderator", {
          action: "edited",
          sender: { type: "User", id: 92 },
        }),
        202,
      );
      eq(peer.github.followups.list().length, 0);
      eq(await post("delete", { action: "deleted" }), 202);
      eq(await post("late", { action: "edited", comment }), 204);
      eq(peer.github.followups.list().length, 0);
      eq(peer.history().some((h) => h.event === "reopen-proposed"), false);
    } finally {
      peer.close();
    }
  },
);
disk(
  "追記の内容、閉じた主体、審査と同秒の編集を再確認し、人が閉じた場合は提案だけを登録",
  async (q) => {
    const { post, issue, comment } = await closedFixture(q);
    eq(await post("followup"), 202);
    const target = q.closedTarget(1)!;
    const closer = { id: 41, type: "User" };
    const request = async (req: Request) => {
      eq(req.method, "GET");
      if (req.url === issueUrl) {
        return Response.json({ ...issue, closed_by: closer });
      }
      eq(req.url, api + "/issues/comments/51");
      return await Promise.resolve(Response.json(comment));
    };
    const proof = await followupProof(q, target, 51, request);
    if (!proof) throw Error("Missing comparison");
    const review = {
      ...target,
      actor: 41,
      record: 13,
      event: 18,
      repo: REPO,
      reason: "additional-info" as const,
    };
    const source: ReassessmentSource = {
      botId: 88,
      request,
      reviewed: () => ({ ...review, followup: proof }),
      latest: () => Promise.resolve({ ...review, action: "closed" }),
    };
    const run = (changes: Partial<ReassessmentSource> = {}) =>
      reassessClosed(q, 1, 13, { ...source, ...changes });
    eq(await run({ reviewed: () => review }), "held");
    eq(
      await run({
        reviewed: () => ({
          ...review,
          followup: { ...proof, digest: "wrong" },
        }),
      }),
      "held",
    );
    const original = comment.body;
    for (
      const change of [
        () => comment.body = "changed",
        () => issue.title = "changed",
        () => closer.id = 99,
      ]
    ) {
      const title = issue.title;
      eq(
        await run({
          latest: (i, s) => {
            change();
            return source.latest(i, s);
          },
        }),
        "held",
      );
      issue.title = title;
      comment.body = original;
      closer.id = 41;
    }
    eq(q.history().some((h) => h.event === "reopen-proposed"), false);
    eq(await run(), "proposed");
    eq(q.github.followups.waiting(), false);
    eq(q.history().filter((h) => h.event === "reopen-proposed").length, 1);
    eq(q.outbox.pending("github").length, 0);
    eq(q.claimCandidate(), null);
  },
);

disk(
  "追記の最終読み取り中に別接続で削除を受け取れば古い審査を適用しない",
  async (q, path) => {
    const { post, issue, comment } = await closedFixture(q);
    eq(await post("followup"), 202);
    const target = q.closedTarget(1)!;
    const request = (req: Request) =>
      Promise.resolve(Response.json(
        req.url === issueUrl
          ? { ...issue, closed_by: { type: "User", id: 41 } }
          : comment,
      ));
    const proof = await followupProof(q, target, 51, request);
    if (!proof) {
      throw Error("Missing comparison");
    }
    const review = {
      ...target,
      actor: 41,
      record: 13,
      event: 18,
      repo: REPO,
      reason: "recurrence" as const,
      followup: proof,
    };
    let reads = 0;
    const peer = new Queue(path);
    try {
      eq(
        await reassessClosed(peer, 1, 13, {
          botId: 88,
          reviewed: () => review,
          latest: () => Promise.resolve({ ...review, action: "closed" }),
          request: async (req) => {
            const result = await request(req);
            if (req.url.endsWith("/comments/51") && ++reads === 2) {
              eq(await post("delete", { action: "deleted" }), 202);
            }
            return result;
          },
        }),
        "held",
      );
      eq(reads, 2);
      eq(peer.github.followups.list().length, 0);
      eq(peer.history().some((h) => h.event === "reopen-proposed"), false);
    } finally {
      peer.close();
    }
  },
);
disk(
  "未審査の追記を監視し無関係と確認した版だけを外す。編集されれば再度確認する",
  async (q, path) => {
    const { post, issue, comment } = await closedFixture(q);
    eq(await post("followup"), 202);
    const target = q.closedTarget(1)!;
    const request = (req: Request) =>
      Promise.resolve(
        Response.json(
          req.url === issueUrl
            ? { ...issue, closed_by: { type: "User", id: 41 } }
            : comment,
        ),
      );
    const proof = await followupProof(q, target, 51, request);
    if (!proof) throw Error("Missing comparison");
    const review = {
      ...target,
      actor: 41,
      record: 13,
      event: 18,
      repo: REPO,
      reason: "unrelated" as const,
      followup: proof,
    };
    const source = {
      botId: 88,
      request,
      reviewed: () => review,
      latest: () => Promise.resolve({ ...review, action: "closed" }),
    };
    const observe = async () => {
      const stop = new AbortController();
      let result = "";
      await monitorServices(
        q,
        {
          reassessments: {
            intervalMs: 10,
            config: { ...source, next: () => Promise.resolve(null) },
          },
        },
        stop.signal,
        ({ state }) => {
          result = state;
          stop.abort();
        },
      );
      return result;
    };
    eq(await observe(), "waiting");
    eq(q.dashboardJobs()[0].followupPending, undefined);
    eq(q.dashboardJobs(true)[0].followupPending, true);
    eq(await reassessClosed(q, 1, 13, source), "dismissed");
    eq(await observe(), "idle");
    eq(q.dashboardJobs(true)[0].followupPending, undefined);
    eq(q.audits().filter((a) => a.action === "followup-unrelated").length, 1);
    const peer = new Queue(path);
    try {
      eq(peer.github.followups.list().length, 0);
      eq(await post("edit", { action: "edited" }), 202);
      eq(await observe(), "waiting");
      eq(await reassessClosed(peer, 1, 13, source), "held");
      eq(peer.github.followups.list().length, 1);
      eq(peer.get(1)?.hold, "human-closed");
      eq(peer.history().some((h) => h.event === "reopen-proposed"), false);
    } finally {
      peer.close();
    }
  },
);
for (const interrupt of [false, true]) {
  disk(
    "終了案件の機密追記は外部再取得を待たず非公開へ引き継ぐ 監査中断=" +
      interrupt,
    async (q, path) => {
      const { post } = await closedFixture(q);
      eq(await post("private-followup"), 202);
      const target = q.closedTarget(1)!;
      const review = {
        ...target,
        record: 13,
        repo: REPO,
        reason: "security" as const,
        comment: 51,
      };
      let reads = 0;
      const unavailable = () => {
        reads++;
        return Promise.reject(Error("offline"));
      };
      const source = {
        botId: 88,
        request: unavailable,
        latest: unavailable,
        reviewed: () => review,
      };
      eq(
        await reassessClosed(q, 1, 13, {
          ...source,
          reviewed: () => ({
            ...review,
            comment: 58,
          }),
        }),
        "held",
      );
      eq(q.github.referrals.pending().length, 0);
      const db = new DatabaseSync(path);
      try {
        if (interrupt) {
          db.exec(
            "CREATE TRIGGER interrupt_review BEFORE INSERT ON audit WHEN NEW.action='classify' BEGIN SELECT RAISE(ABORT,'stop'); END;",
          );
        }
        eq(
          await reassessClosed(q, 1, 13, source),
          interrupt ? "held" : "isolated",
        );
        if (interrupt) db.exec("DROP TRIGGER interrupt_review");
      } finally {
        db.close();
      }
      eq(reads, 0);
      const peer = new Queue(path);
      try {
        eq(peer.get(1)?.hold, "security");
        eq(peer.github.followups.list().length, 0);
        eq(peer.dashboardJobs(true).length, 0);
        eq(peer.outbox.pending().length, 0);
        eq(peer.github.referrals.pending().length, 1);
        const ref = peer.github.referrals.pending()[0];
        if (interrupt) {
          const pending = peer.github.get(1)!;
          eq(peer.github.confirm(1, pending.revision, "normal"), "stale");
          eq(peer.github.confirm(1, pending.revision, "security"), "security");
        }
        eq(await reassessClosed(peer, 1, 13, source), "held");
        eq(peer.github.referrals.pending().length, 1);
        eq(peer.github.referrals.pending()[0].reference, ref.reference);
      } finally {
        peer.close();
      }
    },
  );
}
for (
  const order of [
    "normal",
    "edited",
    "deleted",
    "different-close",
    "intervening",
    "rollback",
  ]
) {
  disk(
    "終了通知より先に追記を受け取り再起動後に同じ終了だけに結び付ける " + order,
    async (q, path) => {
      const f = await fixture(q);
      const issue = {
        ...f.issue,
        state: "closed",
        closed_at: replied,
        updated_at: edited,
      };
      const comment = { ...f.comment, created_at: edited, updated_at: edited };
      const post = (id: string, patch: object = {}) =>
        f.send(q, id, { issue, comment, ...patch });
      eq(await post("early"), 202);
      eq(await post("early"), 204);
      eq(q.github.followups.list().length, 0);
      eq(q.github.answers.list().length, 0);
      eq(q.get(1)?.stage, "reporter");
      if (order === "edited" || order === "deleted") {
        eq(await post("changed", { action: order }), 202);
        eq(await post("late-create"), 204);
      }
      const peer = new Queue(path);
      try {
        if (order === "intervening") {
          eq(
            await f.send(peer, "reopened", {
              action: "reopened",
              issue: f.issue,
            }, "issues"),
            202,
          );
        }
        const closeTime = order === "different-close" ? edited : replied;
        const close = () =>
          f.send(peer, "close", {
            action: "closed",
            issue: { ...issue, closed_at: closeTime, updated_at: closeTime },
          }, "issues");
        if (order === "rollback") {
          const db = new DatabaseSync(path);
          try {
            db.exec(
              "CREATE TRIGGER fail_binding BEFORE UPDATE OF intake ON github_followups BEGIN SELECT RAISE(ABORT,'interrupt'); END;",
            );
            eq(await close(), 503);
            eq(peer.github.get(1), undefined);
            eq(peer.github.followups.waiting(), false);
            db.exec("DROP TRIGGER fail_binding");
          } finally {
            db.close();
          }
        }
        eq(await close(), 202);
        eq(peer.github.followups.waiting(), false);
        eq(
          peer.github.confirm(1, peer.github.get(1)!.revision, "normal", {
            ...current,
            state: "closed",
            updatedAt: edited,
          }),
          "closed",
        );
        const show = ["normal", "edited", "rollback"].includes(order);
        const candidates = peer.github.followups.list();
        eq(candidates.length, show ? 1 : 0);
        if (show) {
          eq(candidates[0].comment, 51);
          eq(candidates[0].version, order === "edited" ? 2 : 1);
          eq(peer.dashboardJobs(true)[0].followupPending, true);
        }
        eq(peer.get(1)?.hold, "human-closed");
        eq(peer.outbox.pending("github").length, 0);
        eq(peer.history().some((h) => h.event === "reopen-proposed"), false);
      } finally {
        peer.close();
      }
    },
  );
}
disk(
  "追記で Issue 更新時刻が進んでも終了時刻と最新イベントの一致を独立に確認する",
  async (q) => {
    const f = await fixture(q);
    const issue = {
      ...f.issue,
      state: "closed",
      closed_at: replied,
      updated_at: edited,
      closed_by: { type: "User", id: 41 },
    };
    const comment = { ...f.comment, created_at: edited, updated_at: edited };
    eq(await f.send(q, "early", { issue, comment }), 202);
    eq(
      await f.send(q, "close", {
        action: "closed",
        issue: { ...issue, updated_at: replied },
      }, "issues"),
      202,
    );
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", {
        ...current,
        state: "closed",
        updatedAt: edited,
      }),
      "closed",
    );
    const target = q.closedTarget(1)!;
    const request = (req: Request) =>
      Promise.resolve(Response.json(req.url === issueUrl ? issue : comment));
    const proof = await followupProof(q, target, 51, request);
    if (!proof) throw Error("Missing review");
    const review = {
      ...target,
      actor: 41,
      record: 14,
      event: 19,
      repo: REPO,
      reason: "additional-info" as const,
      followup: proof,
    };
    const run = (updatedAt: string) =>
      reassessClosed(q, 1, 14, {
        botId: 88,
        request,
        reviewed: () => review,
        latest: () =>
          Promise.resolve({ ...review, action: "closed", updatedAt }),
      });
    eq(await run(edited), "held");
    issue.closed_at = edited;
    eq(await run(replied), "held");
    issue.closed_at = replied;
    eq(await run(replied), "proposed");
    eq(q.get(1)?.hold, "human-closed");
    eq(q.outbox.pending("github").length, 0);
  },
);
disk(
  "未着の終了と異なる終了を判断者だけに表示し、審査記録がなくても巡回で知らせる",
  async (q, path) => {
    const f = await fixture(q);
    const issue = {
      ...f.issue,
      state: "closed",
      closed_at: replied,
      updated_at: edited,
    };
    const comment = { ...f.comment, created_at: edited, updated_at: edited };
    const post = (id: string, patch: object = {}) =>
      f.send(q, id, { issue, comment, ...patch });
    const checkSweep = async (db: Queue) => {
      const stop = new AbortController();
      let state = "", reads = 0;
      const unexpected = () => {
        reads++;
        return Promise.reject(Error("unexpected read"));
      };
      await monitorServices(
        db,
        {
          reassessments: {
            intervalMs: 10,
            config: {
              botId: 88,
              next: () => Promise.resolve(null),
              reviewed: () => null,
              latest: unexpected,
              request: unexpected,
            },
          },
        },
        stop.signal,
        (r) => {
          state = r.state;
          stop.abort();
        },
      );
      eq(reads, 0);
      return state;
    };
    eq(await post("first"), 202);
    eq(await checkSweep(q), "waiting");
    eq(await post("other", { comment: { ...comment, id: 52 } }), 202);
    const peer = new Queue(path);
    try {
      eq(peer.dashboardJobs()[0].earlyFollowups, undefined);
      eq(peer.dashboardJobs(true)[0].earlyFollowups?.awaitingClosure, 2);
      eq(peer.dashboardJobs(true)[0].earlyFollowups?.unmatched, 0);
      eq(await post("delete", { action: "deleted" }), 202);
      eq(peer.dashboardJobs(true)[0].earlyFollowups?.awaitingClosure, 1);
      eq(peer.dashboardJobs()[0].closurePending, true);
      eq(
        await f.send(q, "later", {
          issue: { ...issue, closed_at: edited },
          action: "closed",
        }, "issues"),
        202,
      );
      eq(peer.dashboardJobs(true).length, 0);
      eq(
        q.github.confirm(1, q.github.get(1)!.revision, "normal", {
          ...current,
          state: "closed",
          updatedAt: edited,
        }),
        "closed",
      );
      eq(peer.dashboardJobs()[0].closurePending, false);
      eq(peer.dashboardJobs(true)[0].earlyFollowups?.awaitingClosure, 0);
      eq(peer.dashboardJobs(true)[0].earlyFollowups?.unmatched, 1);
      eq(peer.dashboardJobs()[0].earlyFollowups, undefined);
      eq(peer.github.followups.list().length, 0);
      eq(await checkSweep(peer), "waiting");
      eq(
        await post("removed", {
          action: "deleted",
          comment: { ...comment, id: 52 },
        }),
        202,
      );
      eq(await checkSweep(peer), "idle");
      eq(peer.dashboardJobs(true)[0].earlyFollowups, undefined);
      eq(peer.history().some((h) => h.event === "reopen-proposed"), false);
    } finally {
      peer.close();
    }
  },
);

disk(
  "本人回答の適用直前に署名済みの終了後コメントが届いたら再開しない",
  async (q, path) => {
    const f = await fixture(q);
    eq(await f.send(q, "answer"), 202);
    const other = new Queue(path);
    try {
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          async classify() {
            eq(
              await f.send(other, "after-close", {
                issue: {
                  ...f.issue,
                  state: "closed",
                  closed_at: replied,
                  updated_at: edited,
                },
                comment: {
                  ...f.comment,
                  id: 52,
                  created_at: edited,
                  updated_at: edited,
                },
              }),
              202,
            );
            return decision;
          },
        }),
        "stale",
      );
      eq(q.get(1)?.stage, "reporter");
      eq(q.github.restricted(1), true);
      eq(q.github.approvedVersion(1), null);
    } finally {
      other.close();
    }
  },
);

disk(
  "対象外の判定中に回答・質問・報告のどれかが同秒に変わっても候補を捨てない",
  async (q) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    for (const row of [f.comment, f.question, f.issue]) {
      const original = row.body;
      eq(
        await reviewAnswer(q, 51, {
          ...f.policy,
          classify() {
            row.body = "synthetic-edit";
            return { classification: "unrelated" };
          },
        }),
        "unconfirmed",
      );
      eq(q.github.answers.list()[0], 51);
      row.body = original;
    }
    eq(await reviewAnswer(q, 51, f.policy), "resumed");
  },
);

disk(
  "回答巡回は本文を送らず本人・同じ質問・原文・照会ごとの判定が一致する場合だけ再開",
  async (q, path) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    const args = [
      "answers",
      path,
      "5",
      "https://review.invalid",
      "operator",
      "1000",
      "88",
    ];
    const contentDigest = "sha256:" +
      createHash("sha256").update(
        JSON.stringify([
          "answer-v1",
          REPO,
          1,
          1,
          23,
          replied,
          f.issue.title,
          f.issue.body,
          88,
          50,
          posted,
          f.question.body,
          51,
          replied,
          replied,
          f.comment.body,
        ]),
      ).digest("hex");
    const seen = new Set<string>();
    for (
      const patch of [
        { authority: "other" },
        { nonce: "old" },
        { attempt: 2 },
        { question: 52 },
        { botId: 34 },
        { repo: "other" },
        { extra: true },
        { classification: "unknown" },
        { contentDigest: "sha256:" + "a".repeat(64) },
        {},
      ]
    ) {
      const stop = new AbortController();
      let calls = 0, valid = false;
      const states: string[] = [];
      await watchQueue(
        args,
        stop.signal,
        (state) => {
          states.push(state);
          if (state !== "idle" || states.length > 2) stop.abort();
        },
        (r, i) => f.policy.request(new Request(r, i)),
        (req) => {
          calls++;
          const nonce = req.headers.get("X-Steward-Nonce");
          valid = !!nonce && !seen.has(nonce) && req.method === "GET" &&
            !req.body && req.credentials === "omit" &&
            req.redirect === "error" &&
            req.url === "https://review.invalid/v1/answers/1/1/50/51";
          if (nonce) seen.add(nonce);
          return Promise.resolve(
            Response.json({
              authority: "operator",
              repo: REPO,
              issue: 1,
              attempt: 1,
              question: 50,
              comment: 51,
              botId: 88,
              nonce,
              contentDigest,
              classification: "normal",
              ...patch,
            }),
          );
        },
      );
      eq(calls, 1);
      eq(valid, true);
      const match = Object.keys(patch).length === 0;
      eq(states.at(-1), match ? "processed" : "waiting");
      eq(q.github.answers.list().length, match ? 0 : 1);
      eq(q.get(1)?.stage === "reporter", !match);
      eq(f.writes(), 1);
    }
  },
);

disk(
  "回答の承認中に Issue 本文が null から空文字へ変わった場合も再開しない",
  async (q) => {
    const f = await fixture(q);
    eq(await f.send(q, "reply"), 202);
    Object.assign(f.issue, { body: null });
    eq(
      await reviewAnswer(q, 51, {
        ...f.policy,
        classify() {
          f.issue.body = "";
          return decision;
        },
      }),
      "unconfirmed",
    );
    eq(q.github.answers.list()[0], 51);
  },
);

disk(
  "再評価の最終照会で機密の疑いが判明した追記は提案せず同じ版だけ隔離",
  async (q, path) => {
    const { post, issue, comment } = await closedFixture(q);
    eq(await post("recheck"), 202);
    const target = q.closedTarget(1)!;
    const request = (req: Request) =>
      Promise.resolve(Response.json(
        req.url === issueUrl
          ? { ...issue, closed_by: { type: "User", id: 41 } }
          : comment,
      ));
    const proof = await followupProof(q, target, 51, request);
    if (!proof) {
      throw Error("missing comparison");
    }
    const common = { ...target, repo: REPO, record: 13 };
    for (const changed of [true, false]) {
      let reads = 0;
      const result = await reassessClosed(q, 1, 13, {
        botId: 88,
        request,
        reviewed: () =>
          Promise.resolve(
            ++reads === 1
              ? {
                ...common,
                event: 18,
                actor: 41,
                reason: "additional-info",
                followup: proof,
              }
              : {
                ...common,
                revision: common.revision + Number(changed),
                reason: "security",
                comment: 51,
              },
          ),
        latest: () =>
          Promise.resolve({
            issue: 1,
            repo: REPO,
            actor: 41,
            event: 18,
            action: "closed",
            updatedAt: target.closedAt,
          }),
      });
      eq(reads, 2);
      eq(result, changed ? "held" : "isolated");
      eq(q.history().some((row) => row.event === "reopen-proposed"), false);
    }
    const peer = new Queue(path);
    try {
      eq(peer.get(1)?.hold, "security");
      eq(peer.dashboardJobs(true).length, 0);
      eq(peer.outbox.pending().length, 0);
      eq(peer.github.referrals.pending().length, 1);
    } finally {
      peer.close();
    }
  },
);

disk(
  "独立再評価は追記の照合値・版・判定形を限定し、機密判定で外部の原文を取得しない",
  async (q, path) => {
    const { post } = await closedFixture(q);
    eq(await post("closed-reply"), 202);
    const target = q.closedTarget(1)!;
    const normal = {
      ...target,
      event: 18,
      actor: 41,
      reason: "additional-info",
    };
    const security = { ...target, reason: "security", comment: 51 };
    const followup = {
      digest: "sha256:" + "0".repeat(64),
      comment: 51,
      updatedAt: edited,
    };
    let publicReads = 0;
    const variants = [
      { ...normal, followup: { ...followup, extra: 1 } },
      { ...normal, followup: { ...followup, digest: "unknown" } },
      { ...normal, followup: { ...followup, comment: -1 } },
      { ...normal, reason: "invalid", followup },
      { ...security, event: 18 },
      { ...security, modeRevision: target.modeRevision + 1 },
      { ...security, comment: 52 },
      security,
    ];
    for (const review of variants) {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 3000);
      const states: string[] = [];
      try {
        await watchQueue(
          [
            "reassessments",
            path,
            "5",
            "https://review.invalid",
            "registry",
            "1000",
            "88",
          ],
          stop.signal,
          (state) => {
            states.push(state);
            if (
              q.progress.read("reassessments")?.position === 13 ||
              states.length > 2
            ) stop.abort();
          },
          () => {
            publicReads++;
            return Promise.reject(Error("unexpected public request"));
          },
          (req) => {
            const key = req.url.split("/").slice(-2).join("/");
            const nonce = req.headers.get("X-Steward-Nonce");
            const reply = (value: object) =>
              Promise.resolve(
                Response.json({
                  nonce,
                  repo: REPO,
                  authority: "registry",
                  botId: 88,
                  ...value,
                }),
              );
            if (key === "after/0") {
              return reply({ after: 0, entry: { issue: 1, record: 13 } });
            }
            if (key === "after/13") {
              return reply({ after: 13, entry: null });
            }
            if (key === "records/13") return reply({ record: 13, review });
            return Promise.reject(Error("unexpected request"));
          },
        );
      } finally {
        clearTimeout(timer);
      }
      eq(publicReads, 0);
      eq(states.at(-1), review === security ? "processed" : "waiting");
      eq(q.github.referrals.pending().length, review === security ? 1 : 0);
      // A pending follow-up makes the wrap observation waiting too.
      if (
        review !== security && q.progress.read("reassessments")?.position === 0
      ) throw Error("missing record");
    }
    eq(q.get(1)?.hold, "security");
  },
);

disk(
  "終了審査の比較資料は本人や本文を返さず、編集中の資料を破棄し、承認を作らない",
  async (q, path) => {
    const { post, issue, comment } = await closedFixture(q);
    eq(await post("followup"), 202);
    let reads = 0;
    const request = (req: Request) => {
      reads++;
      eq(req.method, "GET");
      return Promise.resolve(
        Response.json(
          req.url === issueUrl
            ? { ...issue, closed_by: { id: 41, type: "User" } }
            : comment,
        ),
      );
    };
    const run = (...args: string[]) => reviewClosed([path, ...args], request);
    for (
      const args of [["list", "-1"], ["target", "01"], ["compare", "1"], [
        "compare",
        "1",
        "51",
        "extra",
      ], ["accept", "1"]]
    ) eq((await run(...args)).ok, false);
    const list = await run("list");
    eq(
      JSON.stringify(list),
      JSON.stringify({
        ok: true,
        repo: REPO,
        candidates: [{ issue: 1, comment: 51, version: 1 }],
        next: null,
      }),
    );
    eq((await run("target", "1")).ok, true);
    eq((await run("compare", "1", "52")).ok, false);
    eq((await run("compare", "2", "51")).ok, false);
    eq(reads, 0);
    const result = await run("compare", "1", "51");
    if (!result.ok || !result.followup) throw Error("Missing proof");
    eq(result.followup.comment, 51);
    eq(result.followup.digest.startsWith("sha256:"), true);
    eq(Object.keys(result).sort().join(), "followup,ok,repo,target");
    eq(/synthetic|reporter|actor|login/.test(JSON.stringify(result)), false);
    eq(reads, 2);
    const changed = await reviewClosed(
      [path, "compare", "1", "51"],
      async (req) => {
        const response = await request(req);
        eq(await post("edit", { action: "edited" }), 202);
        return response;
      },
    );
    eq(changed.ok, false);
    eq(reads, 3);
    eq(q.get(1)?.hold, "human-closed");
    eq(q.history().some((h) => h.event === "reopen-proposed"), false);
    eq(q.requestMode("paused"), true);
    eq((await run("list")).ok, false);
    eq((await run("compare", "1", "51")).ok, false);
    eq(reads, 3);
  },
);

disk(
  "終了確認時点より古い Issue で追記の比較値を発行せず、無関係として取り下げない",
  async (q) => {
    const f = await fixture(q);
    const issue = {
      ...f.issue,
      state: "closed",
      closed_at: replied,
      updated_at: edited,
      closed_by: { type: "User", id: 41 },
    };
    const comment = { ...f.comment, created_at: edited, updated_at: edited };
    eq(await f.send(q, "early", { issue, comment }), 202);
    eq(
      await f.send(q, "close", {
        action: "closed",
        issue: { ...issue, updated_at: replied },
      }, "issues"),
      202,
    );
    const approved = "2026-12-01T00:00:04Z";
    eq(
      q.github.confirm(1, q.github.get(1)!.revision, "normal", {
        ...current,
        state: "closed",
        updatedAt: approved,
      }),
      "closed",
    );
    const target = q.closedTarget(1)!;
    eq(target.updatedAt, approved);
    let reads = 0;
    const request = (req: Request) => {
      reads++;
      return Promise.resolve(
        Response.json(req.url === issueUrl ? issue : comment),
      );
    };
    eq(await followupProof(q, target, 51, request), undefined);
    eq(reads, 1);
    const digest = "sha256:" +
      createHash("sha256").update(
        JSON.stringify([
          "closed-comment-v1",
          REPO,
          1,
          target.intake,
          23,
          51,
          1,
          edited,
          edited,
          edited,
          replied,
          "User",
          41,
          issue.title,
          issue.body,
          comment.body,
        ]),
      ).digest("hex");
    eq(
      await reassessClosed(q, 1, 15, {
        botId: 88,
        request,
        reviewed: () => ({
          ...target,
          repo: REPO,
          record: 15,
          event: 19,
          actor: 41,
          reason: "unrelated",
          followup: { comment: 51, updatedAt: edited, digest },
        }),
        latest: () =>
          Promise.resolve({
            repo: REPO,
            issue: 1,
            actor: 41,
            event: 19,
            action: "closed",
            updatedAt: replied,
          }),
      }),
      "held",
    );
    eq(q.github.followups.waiting(), true);
    issue.updated_at = approved;
    const proof = await followupProof(q, target, 51, request);
    eq(proof?.updatedAt, approved);
  },
);

for (const early of [true, false]) {
  disk(
    "異なる終了時刻の編集で以前の追記を再審査しない " +
      (early ? "終了通知前" : "終了確定後"),
    async (q, path) => {
      const f = await fixture(q);
      const issue = {
        ...f.issue,
        state: "closed",
        closed_at: replied,
        updated_at: edited,
      };
      const comment = { ...f.comment, created_at: edited, updated_at: edited };
      const close = async () => {
        eq(
          await f.send(q, "close", {
            action: "closed",
            issue: { ...issue, updated_at: replied },
          }, "issues"),
          202,
        );
        eq(
          q.github.confirm(1, q.github.get(1)!.revision, "normal", {
            ...current,
            state: "closed",
            updatedAt: replied,
          }),
          "closed",
        );
      };
      if (!early) await close();
      eq(await f.send(q, "first", { issue, comment }), 202);
      if (!early) eq(q.github.followups.list().length, 1);
      const later = "2026-12-01T00:00:05Z";
      const edit = {
        action: "edited",
        issue: {
          ...issue,
          closed_at: "2026-12-01T00:00:04Z",
          updated_at: later,
        },
        comment: { ...comment, updated_at: later },
      };
      const db = new DatabaseSync(path);
      try {
        db.exec(
          "CREATE TRIGGER fail_conflict BEFORE INSERT ON github_followup_conflicts BEGIN SELECT RAISE(ABORT,'interrupt'); END;",
        );
        eq(await f.send(q, "edit", edit), 503);
        eq(
          db.prepare("SELECT version FROM github_followups WHERE comment=51")
            .get()?.version,
          1,
        );
        eq(q.github.followups.list().length, early ? 0 : 1);
        db.exec("DROP TRIGGER fail_conflict");
      } finally {
        db.close();
      }
      eq(await f.send(q, "edit", edit), 202);
      if (early) await close();
      const peer = new Queue(path);
      try {
        eq(peer.github.followups.list().length, 0);
        eq(peer.dashboardJobs()[0].earlyFollowups, undefined);
        eq(peer.dashboardJobs(true)[0].earlyFollowups?.unmatched, 1);
        eq(peer.github.followups.needsAttention(), true);
        eq(await f.send(peer, "edit", edit), 204);
        const newer = "2026-12-01T00:00:06Z";
        const { closed_at: _missing, ...withoutClosure } = issue;
        eq(
          await f.send(peer, "missing-time", {
            action: "edited",
            issue: { ...withoutClosure, updated_at: newer },
            comment: { ...comment, updated_at: newer },
          }),
          202,
        );
        eq(peer.github.followups.list().length, 0);
        eq(
          await f.send(peer, "delayed", {
            ...edit,
            issue: { ...issue, updated_at: later },
          }),
          204,
        );
        eq(peer.get(1)?.stage, "closed");
        eq(
          await f.send(peer, "delete-conflict", { ...edit, action: "deleted" }),
          202,
        );
        eq(peer.dashboardJobs(true)[0].earlyFollowups, undefined);
      } finally {
        peer.close();
      }
    },
  );
}
