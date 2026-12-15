import { deliveryTransport } from "./delivery_transport.ts";
import type { AnswerCandidate } from "./github_answer_store.ts";
import { bounded, githubJson, type GitHubTransport } from "./github_http.ts";
import { timestamp } from "./github_intake.ts";
import { publishedQuestion, receiveAnswer } from "./github_questions.ts";
import { issueState } from "./github_reader.ts";
import { type Queue, REPO } from "./queue.ts";

type Review = Readonly<{
  issue: number;
  attempt: number;
  title: string;
  report: string | null;
  updatedAt: string;
  question: number;
  prompt: string;
  comment: number;
  answer: string;
  reporter: number;
  created: string;
  updated: string;
  asked: string;
}>;
type Decision =
  | { classification: "normal"; replyTo: number }
  | { classification: "security" | "unrelated" }
  | null;
export type AnswerPolicy = {
  botId: number;
  request: GitHubTransport;
  // Trusted, read-only review of this exact Issue and reply. User text, a
  // mention, an apparent quote or a webhook field cannot authorize resumption.
  classify: (
    input: Review,
    signal: AbortSignal,
  ) => Decision | Promise<Decision>;
  signal?: AbortSignal;
};
type Result = "resumed" | "security" | "unrelated" | "unconfirmed" | "stale";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unconfirmed answer");
}

async function readReport(send: GitHubTransport, c: AnswerCandidate) {
  const raw = await githubJson(send, "/issues/" + c.issue) as {
    title?: string;
    body?: string | null;
    user?: { id?: number };
  };
  const issue = issueState(c.issue, raw);
  check(
    issue.state === "open" && !issue.assigned && issue.author === "User" &&
      raw.user?.id === c.reporter && issue.updatedAt >= c.approvedAt &&
      issue.updatedAt >= c.seen && issue.updatedAt >= c.updated &&
      typeof raw.title === "string" &&
      (raw.body === null || typeof raw.body === "string"),
  );
  return {
    title: raw.title,
    report: raw.body,
    updatedAt: issue.updatedAt,
  };
}

export async function readReply(
  send: GitHubTransport,
  c: Pick<
    AnswerCandidate,
    "comment" | "issue" | "created" | "updated" | "reporter"
  >,
) {
  const raw = await githubJson(send, "/issues/comments/" + c.comment) as {
    id?: number;
    issue_url?: string;
    user?: { type?: string; id?: number };
    created_at?: string;
    updated_at?: string;
    body?: string;
  };
  check(
    raw?.id === c.comment && raw.user?.type === "User" &&
      raw.user.id === c.reporter && raw.created_at === c.created &&
      raw.updated_at === c.updated && typeof raw.body === "string" &&
      raw.body.trim() &&
      raw.issue_url ===
        "https://api.github.com/repos/" + REPO + "/issues/" + c.issue,
  );
  return raw.body;
}

// Invoke explicitly for IDs from q.github.answers.list(). No implicit fetch,
// webhook-body persistence or automatic decision on a missing response.
export async function reviewAnswer(
  q: Queue,
  comment: number,
  policy: AnswerPolicy,
): Promise<Result> {
  const store = q.github.answers;
  const candidate = store.get(comment);
  if (!candidate) return "stale";
  const c = Object.freeze(candidate);
  const sent = publishedQuestion(q, c.issue);
  if (
    !sent || sent.botId !== policy.botId || sent.botId === c.reporter ||
    !timestamp(c.approvedAt) || c.created < sent.created ||
    c.comment === sent.comment ||
    (c.created === sent.created && c.comment < sent.comment)
  ) return "unconfirmed";
  const current = () => !policy.signal?.aborted && store.matches(c);
  const request = policy.signal
    ? deliveryTransport(policy.request, policy.signal, current)
    : policy.request;
  const send: GitHubTransport = (req) => {
    check(current() && req.method === "GET");
    return request(req);
  };
  try {
    const before = await readReport(send, c);
    const answer = await readReply(send, c);
    check(current());
    const input = Object.freeze({
      issue: c.issue,
      attempt: c.attempt,
      ...before,
      question: sent.comment,
      prompt: sent.body,
      reporter: c.reporter,
      created: c.created,
      updated: c.updated,
      asked: sent.created,
      comment,
      answer,
    });
    const decision = await bounded(
      async (signal) => await policy.classify(input, signal),
      policy.signal,
    );
    if (!current()) return "stale";
    if (decision?.classification === "security") {
      return q.github.quarantineAnswer(c) ? "security" : "stale";
    }
    check(
      decision?.classification === "unrelated" ||
        (decision?.classification === "normal" &&
          decision.replyTo === sent.comment),
    );
    // Re-read after the decision. Edits can share a timestamp, and deletion,
    // reassignment, or a withdrawn question need not have arrived by webhook.
    check(
      sent.matches(await githubJson(send, "/issues/comments/" + sent.comment)),
    );
    check(await readReply(send, c) === answer);
    const after = await readReport(send, c);
    check(
      before.updatedAt === after.updatedAt && before.title === after.title &&
        before.report === after.report && current(),
    );
    if (decision.classification === "unrelated") {
      return store.ignore(c) ? "unrelated" : "stale";
    }
    return receiveAnswer(q, {
        repo: REPO,
        issue: c.issue,
        actor: "human",
        reporterId: c.reporter,
        authorId: c.reporter,
        commentId: comment,
        replyTo: sent.comment,
        created: c.created,
        classification: "normal",
      }, { candidate: c, updatedAt: after.updatedAt })
      ? "resumed"
      : "stale";
  } catch {
    return current() ? "unconfirmed" : "stale";
  }
}
