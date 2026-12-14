import { Queue, REPO } from "../queue.ts";
import {
  api,
  eq,
  issue,
  signedDelivery,
  state,
  updatedAt,
} from "./signed_case.ts";
import { followupProof, reassessClosed } from "../github_reassessment.ts";

export const earlyLost = 78;
export async function exerciseEarly(path: string, crash: boolean) {
  const q = new Queue(path);
  const closedAt = "2026-12-10T12:00:02Z", posted = "2026-12-10T12:00:03Z";
  const user = { type: "User", id: 13 }, closer = { type: "User", id: 29 };
  const report = {
    ...state,
    user,
    state: "closed",
    closed_at: closedAt,
    updated_at: posted,
    closed_by: closer,
    title: "synthetic",
    body: null,
  };
  const comment = {
    id: 6001,
    user,
    issue_url: api + "/issues/" + issue,
    created_at: posted,
    updated_at: posted,
    body: "synthetic reply",
  };
  const payload = { repository: { full_name: REPO }, issue: report };
  const deliver = await signedDelivery("issue_comment", {
    ...payload,
    comment,
    sender: user,
    action: "created",
  });
  try {
    if (crash) {
      const opening = await signedDelivery();
      eq((await opening(q)).status, 202);
      eq(
        q.github.confirm(issue, q.github.get(issue)!.revision, "normal", {
          issue,
          state: "open",
          author: "User",
          assigned: false,
          updatedAt,
        }),
        "queued",
      );
      eq((await deliver(q, "early")).status, 202);
      eq(q.github.followups.list().length, 0);
      Deno.exit(earlyLost);
    }
    // Observe the durable gate before replaying any notice in the parent.
    eq(q.get(issue)?.stage, "queued");
    eq(q.github.approvedVersion(issue), null);
    eq(q.github.restricted(issue), true);
    eq(q.claim(), null);
    eq(q.dashboardJobs(true)[0].earlyFollowups?.awaitingClosure, 1);
    eq(q.dashboardJobs()[0].closurePending, true);
    eq(q.github.followups.needsAttention(), true);
    eq((await deliver(q, "early")).status, 204);
    eq((await deliver(q, "retry")).status, 204);
    const close = await signedDelivery("issues", {
      ...payload,
      issue: { ...report, updated_at: closedAt },
      sender: closer,
      action: "closed",
    });
    eq((await close(q, "close")).status, 202);
    eq(q.github.followups.list().length, 0);
    eq(
      q.github.confirm(issue, q.github.get(issue)!.revision, "normal", {
        issue,
        state: "closed",
        author: "User",
        assigned: false,
        updatedAt: posted,
      }),
      "closed",
    );
    eq(q.dashboardJobs()[0].closurePending, false);
    const list = q.github.followups.list();
    eq(list.length, 1);
    eq(list[0].version, 1);
    const request = (r: Request) => {
      eq(r.method, "GET");
      if (r.url === comment.issue_url) {
        return Promise.resolve(Response.json(report));
      }
      eq(r.url, api + "/issues/comments/" + comment.id);
      return Promise.resolve(Response.json(comment));
    };
    const target = q.closedTarget(issue)!;
    const proof = await followupProof(q, target, comment.id, request);
    if (!proof) throw Error("Missing review comparison");
    const review = {
      ...target,
      followup: proof,
      record: 8,
      reason: "additional-info" as const,
      actor: closer.id,
      event: 49,
      repo: REPO,
    };
    const source = {
      botId: 7,
      request,
      reviewed: () => review,
      latest: () =>
        Promise.resolve({ ...review, updatedAt: closedAt, action: "closed" }),
    };
    eq(await reassessClosed(q, issue, 8, source), "proposed");
    eq(await reassessClosed(q, issue, 8, source), "held");
    eq(
      q.outbox.pending("discord").filter((r) => r.event === "reopen-proposed")
        .length,
      1,
    );
    eq(q.outbox.pending("github").length, 0);
    eq(q.claimCandidate(), null);
  } finally {
    q.close();
  }
}
