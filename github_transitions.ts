import { createHash } from "node:crypto";
import { readReply } from "./github_answers.ts";
import { deliveryTransport } from "./delivery_transport.ts";
import type { DispatchCheck } from "./delivery.ts";
import { bounded, githubJson, type GitHubTransport } from "./github_http.ts";
import { timestamp } from "./github_intake.ts";
import { issueState, unchangedTransition } from "./github_reader.ts";
import { type AsyncAdapter, NotSent, type Operation } from "./outbox.ts";
import {
  type Locale,
  mergedNotice,
  type Resolution,
  resolutionNotice,
} from "./public_reply.ts";
import { type Queue, REPO } from "./queue.ts";

type Target = {
  authority?: string;
  botId: number;
  issueUpdatedAt: string;
  // The last state event on this issue, including changes in the same second.
  predecessor: number | null;
  locale: Locale;
  evidence: Resolution | { kind: "merged" } | { kind: "recurrence" };
};
export type StateApproval = Target & { approvedDigest: string };
export type TransitionIntent = Readonly<{
  authority?: string;
  key: string;
  repo: typeof REPO;
  issue: number;
  botId: number;
  from: "open" | "closed";
  to: "open" | "closed";
  updatedAt: string;
  predecessor: number | null;
  body: string;
  digest: string;
}>;
type Evidence = {
  key: string;
  digest: string;
  event: number;
  comment: number;
  updatedAt: string;
};
// A separate GET followed by PATCH cannot guarantee this. Enable only for a
// trusted writer with a durable operation key, exact predecessor, no assignee,
// matching issue version, and atomic state + notice. Never retry partial effects.
export interface IssueWriter {
  readonly authority?: string;
  readonly botId?: number;
  guarantee: "conditional-once";
  change(
    intent: Intent,
    signal: AbortSignal,
  ): Promise<"submitted" | "definitely-not-sent">;
  inspect(key: string, signal: AbortSignal): Promise<Evidence | null>;
}
type Intent = TransitionIntent;

// Correlate a signed notification with the latest independently observed
// timeline event. If that cannot be proven, retain the ordinary intake hold.
export async function confirmOwnTransition(q: Queue, issue: number, input: {
  botId: number;
  request: GitHubTransport;
  latest: (issue: number, signal: AbortSignal) => Promise<
    {
      repo: string;
      issue: number;
      botId: number;
      event: number;
      action: "closed" | "reopened";
      updatedAt: string;
    } | null
  >;
}, stop?: AbortSignal) {
  const revision = q.modeRevision();
  const pending = q.github.stateWrites.pending(issue);
  if (!pending || q.mode() === "emergency" || pending.botId !== input.botId) {
    return false;
  }
  try {
    const current = () =>
      !stop?.aborted && q.modeRevision() === revision &&
      q.mode() !== "emergency";
    const request = stop
      ? deliveryTransport(input.request, stop, current)
      : input.request;
    const raw = await githubJson(request, "/issues/" + issue) as {
      closed_at?: string;
      user?: { type: string; id: number };
      closed_by?: { id: number; type: string };
    };
    const snapshot = issueState(issue, raw);
    const closed = pending.action === "closed";
    if (
      snapshot.assigned || snapshot.state !== (closed ? "closed" : "open") ||
      (closed && raw.closed_at !== undefined &&
        raw.closed_at !== pending.eventAt) ||
      (closed &&
        (raw.closed_by?.type !== "Bot" || raw.closed_by.id !== pending.botId))
    ) return false;
    const followup = pending.followup;
    if (followup && snapshot.updatedAt < followup.seen) return false;
    let reply: string | undefined;
    if (snapshot.updatedAt !== pending.updatedAt) {
      // Never infer ownership from a comment. The signed state event and
      // independent timeline must still agree with the original receipt.
      if (
        !closed || !followup || snapshot.updatedAt < pending.updatedAt ||
        raw.closed_at !== pending.eventAt ||
        followup.closedAt !== pending.eventAt ||
        followup.seen !== snapshot.updatedAt ||
        followup.updated !== snapshot.updatedAt ||
        raw.user?.type !== "User" || raw.user.id !== followup.reporter ||
        !current()
      ) return false;
      reply = await readReply(request, followup);
    }
    if (!current() || !timestamp(pending.eventAt)) return false;
    const event = await bounded((signal) => input.latest(issue, signal), stop);
    if (
      !current() || event?.repo !== REPO || event.issue !== issue ||
      event.botId !== pending.botId ||
      event.action !== pending.action || event.event !== pending.event ||
      event.updatedAt !== pending.eventAt
    ) return false;
    if (
      reply !== undefined && followup &&
      await readReply(request, followup) !== reply
    ) return false;
    if (
      !current() ||
      !unchangedTransition(
        issue,
        raw,
        await githubJson(request, "/issues/" + issue),
      ) || !current()
    ) return false;
    return q.github.stateWrites.accept(pending, revision);
  } catch {
    return false;
  }
}
export interface TransitionPolicy {
  reviewed: (id: number) => StateApproval | null;
  writer: IssueWriter;
}
const api = "https://api.github.com/repos/" + REPO;
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Issue state not confirmed");
}
function render(op: Readonly<Operation>, target: Target) {
  const { botId, locale, evidence, issueUpdatedAt: updatedAt, predecessor } =
    target;
  const { issue, id } = op;
  check(
    op.target === "github" && positive(issue) && positive(id) &&
      positive(botId) &&
      timestamp(updatedAt) && (predecessor === null || positive(predecessor)) &&
      (locale === "ja" || locale === "en"),
  );
  const { job, detail, priorClose } = JSON.parse(op.payload);
  check(job?.issue === issue && !job.hold);
  const d = JSON.parse(detail);
  let message: string | null;
  if (op.event === "closed") {
    check(
      job.stage === "closed" && evidence.kind !== "recurrence" &&
        evidence.kind === d.kind,
    );
    if (evidence.kind === "merged") {
      const c = d.confirmation;
      check(
        c && positive(c.pr) && positive(c.revision) && timestamp(c.mergedAt) &&
          typeof c.authority === "string" && c.authority.trim() &&
          /^[a-f0-9]{40}$/.test(c.commit) &&
          c.run === job.expected && Array.isArray(c.parents) &&
          c.parents.length === 2 && c.parents[1] === job.sha &&
          job.sha === d.sha && /^[a-f0-9]{40}$/.test(d.sha),
      );
      message = mergedNotice(locale);
    } else {
      check(positive(d.revision));
      message = resolutionNotice(issue, evidence, locale);
    }
    check(message && message === d.message);
  } else {
    check(
      op.event === "reopened" && job.stage === "queued" &&
        positive(priorClose) && priorClose < id &&
        evidence.kind === "recurrence" && positive(predecessor) &&
        typeof d.changeId === "string" && d.changeId.trim(),
    );
    message = locale === "ja"
      ? "Floorp Steward (Bot) — 追加情報を受けて再調査します。"
      : "Floorp Steward (Bot) — We will investigate again following new information.";
  }
  const key = "Floorp/github/" + issue + "/" + id;
  return {
    key,
    repo: REPO,
    issue,
    botId,
    updatedAt,
    predecessor,
    from: op.event === "closed" ? "open" : "closed",
    to: op.event === "closed" ? "closed" : "open",
    ...(target.authority === undefined ? {} : { authority: target.authority }),
    body: message + "\n\n<!-- " + key + " -->",
  } as const;
}
// Preserve the original approval format so pre-upgrade reservations can
// still be reconciled. Include the internal decision without publishing it.
function transitionDigest(
  op: Pick<Operation, "event" | "payload">,
  draft: Omit<Intent, "digest">,
) {
  return "sha256:" +
    createHash("sha256").update(JSON.stringify([draft, op.event, op.payload]))
      .digest("hex");
}
export function validSavedTransition(
  op: Pick<Operation, "event" | "payload" | "id" | "issue">,
  saved: TransitionIntent,
) {
  const { digest, ...draft } = saved;
  const close = op.event === "closed";
  return (close || op.event === "reopened") && saved.repo === REPO &&
    positive(saved.botId) &&
    positive(op.id) && positive(op.issue) && saved.issue === op.issue &&
    saved.key === "Floorp/github/" + op.issue + "/" + op.id &&
    saved.from === (close ? "open" : "closed") &&
    saved.to === (close ? "closed" : "open") &&
    (positive(saved.predecessor) || (close && saved.predecessor === null)) &&
    timestamp(saved.updatedAt) &&
    typeof saved.body === "string" &&
    saved.body.endsWith("\n\n<!-- " + saved.key + " -->") &&
    transitionDigest(op, draft) === digest;
}
function buildTransition(
  op: Readonly<Operation>,
  target: Target,
): Intent {
  const draft = render(op, target);
  return Object.freeze({ ...draft, digest: transitionDigest(op, draft) });
}
export function previewTransition(
  op: Readonly<Operation>,
  target: Target,
): Promise<Intent> {
  try {
    return Promise.resolve(buildTransition(op, target));
  } catch (error) {
    return Promise.reject(error);
  }
}
export function transitionReady(
  q: Queue,
  op: Readonly<Operation>,
  botId: number,
  policy: TransitionPolicy,
) {
  const doc = policy.reviewed(op.id), job = q.get(op.issue);
  if (
    !doc || doc.botId !== botId ||
    (policy.writer.botId !== undefined && policy.writer.botId !== botId) ||
    !job || job.hold ||
    policy.writer.guarantee !== "conditional-once" ||
    policy.writer.authority !== doc.authority
  ) return false;
  const intent = render(op, doc);
  const current = q.github.approvedVersion(op.issue);
  if (intent.to === "closed") {
    return job.stage === "closed" && current === doc.issueUpdatedAt;
  }
  const owned = q.github.stateWrites.ownedClose(op.issue);
  if (job.stage !== "queued" || (!owned && !current)) return false;
  // Recheck inside the dispatch guard as well as before the Issue read.
  // Withdrawal of evidence cannot establish that an earlier send failed.
  const { priorClose: prior, detail } = JSON.parse(op.payload);
  const { changeId, reassessment } = JSON.parse(detail);
  if (
    changeId.startsWith("reassessment/") &&
    (!reassessment || reassessment.updatedAt !== doc.issueUpdatedAt ||
      !q.github.followups.unchanged(
        op.issue,
        reassessment.intake,
        reassessment.followupRevision,
      ))
  ) return false;
  const receipt = q.outbox.priorClose(op.issue, prior);
  if (typeof receipt !== "string") return false;
  const r = JSON.parse(receipt);
  return r?.kind === "closed" && r.repo === REPO && r.issue === op.issue &&
    r.botId === botId && r.id === prior &&
    r.event === doc.predecessor && timestamp(r.updatedAt) &&
    r.updatedAt <= doc.issueUpdatedAt &&
    (owned
      ? owned.event === r.event && owned.updatedAt === r.updatedAt
      : !!current && r.updatedAt >= current);
}
export function githubTransitions(
  q: Queue,
  policy: TransitionPolicy,
  request: GitHubTransport,
  botId: number,
  canPublish: DispatchCheck,
  stop?: AbortSignal,
): AsyncAdapter {
  const { writer, reviewed } = policy;
  const revision = q.modeRevision();
  const sameBot = () => writer.botId === undefined || writer.botId === botId;
  function intent(key: string, op: Readonly<Operation>) {
    const approval = structuredClone(reviewed(op.id));
    check(
      approval && approval.botId === botId &&
        approval.authority === writer.authority,
    );
    const draft = buildTransition(op, approval);
    check(key === draft.key && draft.digest === approval.approvedDigest);
    return draft;
  }
  async function confirm(d: Intent, id: number) {
    const proof = await bounded(
      (signal) => writer.inspect(d.key, signal),
      stop,
    );
    check(
      proof && proof.key === d.key && proof.digest === d.digest &&
        positive(proof.event) &&
        proof.event !== d.predecessor && positive(proof.comment) &&
        timestamp(proof.updatedAt) &&
        proof.updatedAt >= d.updatedAt,
    );
    const event = await githubJson(
      request,
      "/issues/events/" + proof.event,
    ) as {
      id: number;
      issue: { number: number; repository_url: string };
      actor: { id: number; type: string };
      event: string;
      created_at: string;
    };
    const kind = d.to === "closed" ? "closed" : "reopened";
    check(
      event?.id === proof.event && event.event === kind &&
        event.issue?.number === d.issue &&
        event.issue.repository_url === api && event.actor?.id === botId &&
        event.actor.type === "Bot" &&
        timestamp(event.created_at) && event.created_at >= d.updatedAt &&
        event.created_at <= proof.updatedAt,
    );
    const comment = await githubJson(
      request,
      "/issues/comments/" + proof.comment,
    ) as {
      id: number;
      user: { id: number; type: string };
      issue_url: string;
      body: string;
      created_at: string;
    };
    check(
      comment?.id === proof.comment &&
        comment.issue_url === api + "/issues/" + d.issue &&
        comment.user?.id === botId && comment.user.type === "Bot" &&
        comment.body === d.body &&
        timestamp(comment.created_at) && comment.created_at >= d.updatedAt &&
        comment.created_at <= proof.updatedAt,
    );
    return JSON.stringify({
      kind,
      repo: REPO,
      issue: d.issue,
      id,
      botId,
      event: proof.event,
      eventAt: event.created_at,
      comment: proof.comment,
      created: comment.created_at,
      updatedAt: proof.updatedAt,
    });
  }
  return {
    async lookup(key, op) {
      try {
        const stored = q.github.stateWrites.saved(op);
        check(
          stored && sameBot() && stored.authority === writer.authority &&
            stored.key === key && stored.botId === botId &&
            stored.issue === op.issue,
        );
        check(validSavedTransition(op, stored));
        return {
          kind: "confirmed",
          receipt: await confirm(stored, op.id),
        };
      } catch {
        return { kind: "unknown" };
      }
    },
    async apply(key, input, recheck) {
      const op = Object.freeze({ ...input });
      let submitted = false;
      try {
        const d = intent(key, op);
        const guard = () =>
          check(
            sameBot() && writer.guarantee === "conditional-once" &&
              canPublish(op) && intent(key, op).digest === d.digest,
          );
        guard();
        const raw = await githubJson(request, "/issues/" + d.issue) as {
          closed_by?: { id: number; type: string };
        };
        const live = issueState(d.issue, raw);
        check(
          live.state === d.from && live.updatedAt === d.updatedAt &&
            !live.assigned &&
            (d.from === "open" ||
              (raw.closed_by?.id === botId && raw.closed_by.type === "Bot")),
        );
        if (recheck) await recheck();
        const result = await bounded((signal) => {
          guard();
          check(
            q.github.stateWrites.save(
              op,
              d,
              () => !stop?.aborted && q.outbox.canDispatch(op, revision),
            ),
          );
          submitted = true;
          return writer.change(d, signal);
        });
        if (result === "definitely-not-sent") submitted = false;
        check(result === "submitted");
        return await confirm(d, op.id);
      } catch {
        if (!submitted) throw new NotSent("State change withheld");
        throw Error("State change needs reconciliation");
      }
    },
  };
}
