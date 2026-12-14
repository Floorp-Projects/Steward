import type { DispatchCheck } from "./delivery.ts";
import type { AnswerProof } from "./github_answer_store.ts";
import { githubJson, type GitHubTransport } from "./github_http.ts";
import { timestamp } from "./github_intake.ts";
import { readIssue } from "./github_reader.ts";
import { answerReporter } from "./issue_events.ts";
import { type AsyncAdapter, NotSent, type Operation } from "./outbox.ts";
import { questionText } from "./public_reply.ts";
import { type Queue, REPO } from "./queue.ts";

type QuestionPolicy = {
  botId: number;
  request: GitHubTransport;
  canPublish: DispatchCheck;
  // Last classified version, bound to this operation by the control plane.
  version: (op: Readonly<Operation>) => string | null;
  // An independently observed ID is a lookup hint, never a receipt.
  candidate?: (operationId: number) => number | undefined;
};
const api = "https://api.github.com/repos/" + REPO + "/issues/";
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unconfirmed question");
}
function question(key: string, op: Readonly<Operation>) {
  check(
    op.target === "github" && op.event === "reporter" && positive(op.issue) &&
      positive(op.id) && key === "Floorp/github/" + op.issue + "/" + op.id,
  );
  const { job } = JSON.parse(op.payload);
  check(
    job?.issue === op.issue && job.stage === "reporter" && !job.hold &&
      positive(job.attempt),
  );
  return questionBody(key, op.issue, job.attempt, job.reason);
}
function questionBody(
  key: string,
  issue: number,
  attempt: number,
  reason: string,
) {
  const message = questionText(reason);
  check(message);
  const marker = "<!-- " + key + " -->";
  return {
    issue,
    attempt,
    body: message + "\n\n" + marker,
    marker,
  };
}
type Comment = {
  id?: number;
  user?: { id?: number; type?: string };
  issue_url?: string;
  body?: string;
  created_at?: string;
};
function receipt(
  value: unknown,
  botId: number,
  q: ReturnType<typeof question>,
  id?: number,
) {
  const c = value as Comment;
  check(
    positive(c?.id) && (id === undefined || c.id === id) &&
      c.issue_url === api + q.issue &&
      c.user?.id === botId && c.user.type === "Bot" && c.body === q.body &&
      timestamp(c.created_at),
  );
  return JSON.stringify({
    kind: "question",
    issue: q.issue,
    attempt: q.attempt,
    comment: c.id,
    created: c.created_at,
    botId,
  });
}
export function githubQuestions(
  { request, botId, canPublish, version, candidate }: QuestionPolicy,
): AsyncAdapter {
  check(positive(botId));
  const comment = (id: number, send: GitHubTransport) =>
    githubJson(send, "/issues/comments/" + id);
  return {
    async lookup(key, op) {
      try {
        const q = question(key, op);
        const hint = candidate?.(op.id);
        if (hint !== undefined) {
          check(positive(hint));
          const value = await comment(hint, request);
          check(candidate?.(op.id) === hint);
          return { kind: "confirmed", receipt: receipt(value, botId, q, hint) };
        }
        // Never infer absence, including truncated pages and unavailable comments.
        const list = await githubJson(
          request,
          "/issues/" + q.issue + "/comments?per_page=100",
        );
        check(Array.isArray(list));
        const matching = list.filter((c) =>
          c?.user?.id === botId && typeof c?.body === "string" &&
          c.body.includes(q.marker)
        );
        check(matching.length === 1);
        const id = matching[0].id;
        const expected = receipt(matching[0], botId, q);
        check(receipt(await comment(id, request), botId, q, id) === expected);
        return { kind: "confirmed", receipt: expected };
      } catch {
        return { kind: "unknown" };
      }
    },
    async apply(key, input, recheck) {
      let dispatched = false;
      try {
        const op = Object.freeze({ ...input });
        const q = question(key, op), at = version(op);
        check(timestamp(at));
        const send = (req: Request) => {
          check(canPublish(op) === true && version(op) === at);
          if (req.method === "POST") dispatched = true;
          return request(req);
        };
        const state = await readIssue(
          q.issue,
          new AbortController().signal,
          (url, init) => send(new Request(url, init)),
        );
        check(
          !state.assigned && state.state === "open" && state.updatedAt === at,
        );
        if (recheck) await recheck();
        const result = await githubJson(
          send,
          "/issues/" + q.issue + "/comments",
          "POST",
          { body: q.body },
        ) as Comment;
        const expected = receipt(result, botId, q);
        check(
          receipt(await comment(result.id!, send), botId, q, result.id) ===
            expected,
        );
        return expected;
      } catch {
        if (!dispatched) throw new NotSent("Question withheld");
        throw Error("Question requires reconciliation");
      }
    },
  };
}

export function publishedQuestion(q: Queue, issue: number) {
  const job = q.get(issue);
  if (job?.stage !== "reporter" || job.hold || !job.reason) return;
  const row = q.outbox.questionReceipt(issue, job.attempt);
  if (!row) return;
  try {
    const sent = JSON.parse(row.receipt);
    if (
      sent?.kind !== "question" || !positive(sent.comment) ||
      !positive(sent.botId) || sent.attempt !== job.attempt ||
      sent.issue !== issue || !timestamp(sent.created)
    ) return;
    const expected = questionBody(
      "Floorp/github/" + issue + "/" + row.id,
      issue,
      job.attempt,
      job.reason,
    );
    return {
      id: row.id,
      comment: sent.comment,
      botId: sent.botId,
      created: sent.created,
      body: expected.body,
      matches: (value: unknown) =>
        receipt(value, sent.botId, expected, sent.comment) === row.receipt,
    };
  } catch {
    return;
  }
}

// A trusted classifier supplies the explicit relationship to the published
// comment. A more recent comment by itself does not answer the question.
export function receiveAnswer(
  q: Queue,
  answer: Omit<Parameters<typeof answerReporter>[1], "question"> & {
    replyTo: number;
    created: string;
  },
  proof?: AnswerProof,
) {
  const sent = publishedQuestion(q, answer.issue);
  if (
    !sent || sent.comment !== answer.replyTo || !timestamp(answer.created) ||
    sent.created > answer.created || sent.botId === answer.authorId ||
    answer.commentId === answer.replyTo ||
    (proof && (proof.candidate.reporter !== answer.authorId ||
      proof.candidate.created !== answer.created))
  ) return false;
  return answerReporter(q, { ...answer, question: sent.id }, proof);
}
