import { canVerify } from "./github_content.ts";
import {
  replyCurrent,
  type ReplyPolicy,
  replySuperseded,
  verifyReply,
} from "./discord_intake.ts";
import { type JiraWorkflow, reconcileWorkflow } from "./jira_workflow.ts";
import { deliveryTransport } from "./delivery_transport.ts";
import { approvedPriority } from "./tracking_priority.ts";
import { deliverConfigured, type DispatchCheck } from "./delivery.ts";
import {
  confirmReviewNotice,
  reviewNoticeTarget,
  withdrawChangedOrigins,
} from "./formal_monitor.ts";
import type { FormalInputs } from "./formal_sources.ts";
import { discordDelivery } from "./discord_delivery.ts";
import type { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { type BranchPolicy, prepareBranches } from "./github_branch.ts";
import { githubQuestions } from "./github_questions.ts";
import {
  githubTransitions,
  type TransitionPolicy,
  transitionReady,
} from "./github_transitions.ts";
import {
  knowledgeDelivery,
  type KnowledgeLedger,
  type KnowledgeOptions,
  knowledgePrefix,
  knowledgeReady,
  retainedChecks,
} from "./knowledge_delivery.ts";
import { githubPullRequests, type Publication } from "./github_pull_request.ts";
import { BeforeDispatch, type Operation, type Target } from "./outbox.ts";
import { type Queue, REPO } from "./queue.ts";
import {
  investigationReady,
  trackingAdapter,
  type TrackingOptions,
  trackingScope,
} from "./tracking.ts";
import type { TrackingLedger } from "./tracking_ledger.ts";

type Tracking = Omit<TrackingOptions, "outbox"> & {
  workflow?: JiraWorkflow;
  ledger: TrackingLedger;
  // Approved key for the configured numeric space, never supplied by a job.
  spaceKey: string;
};
type GitHub =
  & Pick<Parameters<typeof githubQuestions>[0], "request" | "botId">
  & {
    questions?: boolean;
    candidate?: (operationId: number) => number | undefined;
    transitions?: TransitionPolicy;
    drafts?:
      & Pick<
        Parameters<typeof githubPullRequests>[0],
        "reviewed" | "updates"
      >
      & { branches?: BranchPolicy };
  };
type Discord =
  & Omit<
    Parameters<typeof discordDelivery>[1],
    "canPublish" | "verifyReview" | "verifyReply" | "reservationCurrent"
  >
  & {
    store: DiscordDeliveryStore;
    replies?: ReplyPolicy;
  };
export type Services = {
  formal?: FormalInputs;
  readOpening?: import("./github_content.ts").OpeningReader;
  tracking?: Tracking;
  knowledge?: Omit<KnowledgeOptions, "canRetain"> & { ledger: KnowledgeLedger };
  github?: GitHub;
  discord?: Discord;
};

// A new write may refer to the existing page or include its peer's URL.
// The two services can complete in either order; only require the peer
// when this operation would render it. Receipt lookups bypass this gate.
function trackingSource(
  q: Queue,
  ledger: TrackingLedger,
  scope: string,
  op: Readonly<Operation>,
) {
  if (op.target !== "jira" && op.target !== "confluence") return false;
  const prior = ledger.head(op.target, op.issue);
  if (
    prior &&
    !ledger.verifiedReference(q.outbox, op.target, op.issue, scope, "current")
  ) return false;
  if (prior && op.event !== "tracking-link") return true;
  const peer = op.target === "jira" ? "confluence" : "jira";
  if (!ledger.confirmed(peer, op.issue)) return op.event !== "tracking-link";
  return !!ledger.verifiedReference(q.outbox, peer, op.issue, scope, "history");
}

// Publishing a private tracker link requires both explicit approval of the
// rendering and matching confirmed objects in the configured tenant.
function matchesCase(
  q: Queue,
  doc: Publication,
  tracking: Tracking | undefined,
  scope: string | undefined,
) {
  const links = doc.publicLinks;
  if (
    !links || !tracking || !scope || links.approved !== true ||
    tracking.site.origin !== "https://" + links.site + ".atlassian.net" ||
    tracking.spaceKey !== links.space
  ) return false;
  const jira = tracking.ledger.verifiedReference(
    q.outbox,
    "jira",
    doc.issue,
    scope,
    "current",
  );
  const page = tracking.ledger.verifiedReference(
    q.outbox,
    "confluence",
    doc.issue,
    scope,
    "current",
  );
  return jira?.intent.scope === scope && page?.intent.scope === scope &&
    jira.result?.key === links.jira && page.result?.id === String(links.page) &&
    jira.intent.peerId === page.result.id &&
    page.intent.peerId === jira.result.id;
}

// One bounded pass. No network defaults or access to secrets. Transports are
// injected per service and remain responsible for the authenticated identity.
export async function deliverServices(
  q: Queue,
  services: Services,
  signal: AbortSignal,
  target?: Target,
) {
  const mode = q.modeRevision();
  if (signal.aborted || q.mode() === "emergency") return;
  // Other SQLite connections cannot signal this process directly. Watch only
  // while a pass is active. A stop followed by a restart still changes the epoch.
  const changed = new AbortController();
  const reads = AbortSignal.any([changed.signal, signal]);
  const watch = setInterval(() => {
    try {
      if (q.modeRevision() === mode) return;
    } catch { /* Unavailable state stops reads. */ }
    changed.abort();
    clearInterval(watch);
  }, 100);
  try {
    await deliverPass(q, services, reads, target, mode, signal);
  } finally {
    clearInterval(watch);
  }
}

async function deliverPass(
  q: Queue,
  services: Services,
  signal: AbortSignal,
  target: Target | undefined,
  mode: number,
  shutdown: AbortSignal,
) {
  const current = () =>
    !signal.aborted && q.mode() !== "emergency" && mode === q.modeRevision();
  const wrap = (send: Parameters<typeof deliveryTransport>[0]) =>
    deliveryTransport(send, signal, current);
  const github = services.github &&
    { ...services.github, request: wrap(services.github.request) };
  const { discord, knowledge, formal } = services;
  const tracking = target !== "discord" && services.tracking
    ? {
      ...services.tracking,
      send: wrap(services.tracking.send),
      site: structuredClone(services.tracking.site),
      stages: structuredClone(services.tracking.stages),
    }
    : undefined;
  const scope = tracking && await trackingScope(tracking.site);
  if (signal.aborted || mode !== q.modeRevision()) return;
  if (
    (target === undefined || target === "discord") &&
    discord?.replies?.inputs.respond &&
    discord.replies.inbox.delivery === discord.store && q.mode() !== "emergency"
  ) {
    discord.replies.inbox.flushReplies(q);
  }
  const version = (op: Readonly<Operation>) =>
    q.github.approvedVersion(op.issue);
  const canRetain = (issue: number) => {
    const job = q.get(issue);
    return !!job && job.hold !== "security" && !q.github.get(issue);
  };
  const checkOrigins = new Set<number>();
  const eligible: DispatchCheck = (op) => {
    if (op.target === "discord") {
      if (
        op.event === "result" &&
        JSON.parse(op.payload)?.job?.stage === "review" &&
        (!formal || !reviewNoticeTarget(q, op.issue, op.payload))
      ) {
        if (formal) checkOrigins.add(op.issue);
        return false;
      }
      if (
        op.event === "closed" ||
        (op.event === "reopened" && JSON.parse(op.payload).priorClose !== null)
      ) {
        const r = q.outbox.stateReceipt(op);
        if (
          !r || r.repo !== REPO || !github || r.botId !== github.botId ||
          !Number.isSafeInteger(r.event) || r.event <= 0 ||
          !Number.isSafeInteger(r.comment) || r.comment <= 0
        ) return false;
      }
      const t = discord?.reviewed(op.id);
      if (op.event === "reply") {
        const policy = discord?.replies;
        if (
          !policy || !t || policy.inbox.delivery !== discord.store ||
          !policy.inputs.respond
        ) return false;
        if (!replyCurrent(q, op, t, policy)) {
          if (t.issue === op.issue && replySuperseded(q, op, policy)) {
            q.outbox.withdrawReply(op);
          }
          return false;
        }
      }
      return !!(discord && t && op.issue === t.issue &&
        discord.store.matches(t, true));
    }
    if (op.target !== "github") {
      if (op.event === "knowledge") {
        if (
          !knowledge ||
          !knowledgeReady(knowledge.ledger, op, { ...knowledge, canRetain })
        ) return false;
        try {
          return knowledgePrefix(q, knowledge.ledger, op, knowledge).every((
            { proof },
          ) => !proof || canVerify(proof, services.readOpening));
        } catch {
          return false;
        }
      }
      if (
        !tracking || !scope || !investigationReady(op, tracking) ||
        !trackingSource(q, tracking.ledger, scope, op)
      ) return false;
      approvedPriority(op, tracking);
      if (op.event === "tracking-link") return true;
      const stage = JSON.parse(op.payload)?.job?.stage;
      return Object.hasOwn(tracking.stages, stage);
    }
    const j = q.get(op.issue), current = version(op);
    if (!j || j.hold) return false;
    if (op.event === "closed" || op.event === "reopened") {
      return !!github?.transitions &&
        transitionReady(q, op, github.botId, github.transitions);
    }
    if (!current) return false;
    if (op.event === "reporter") {
      return github?.questions === true && j.stage === "reporter" &&
        j.attempt === JSON.parse(op.payload)?.job?.attempt;
    }
    if (op.event === "qa" && q.suspendExpiredChoice(op.issue, mode)) {
      return false;
    }
    const doc = github?.drafts?.reviewed(op.id);
    return op.event === "qa" && !!doc && doc.issue === op.issue &&
      (j.stage === "qa" || j.stage === "review") && doc.sha === j.sha &&
      current === doc.issueUpdatedAt && matchesCase(q, doc, tracking, scope);
  };
  const drafts = github?.drafts;
  if (
    (target === undefined || target === "github") && github && drafts?.branches
  ) {
    await prepareBranches(
      q,
      drafts.branches,
      github.botId,
      github.request,
      drafts.reviewed,
      eligible,
      services.readOpening,
      signal,
      shutdown,
    );
    if (signal.aborted || mode !== q.modeRevision()) return;
  }
  const ready: DispatchCheck = (op) => {
    if (!eligible(op)) return false;
    if (op.target !== "github" || op.event !== "qa") return true;
    const doc = drafts?.reviewed(op.id);
    return !!doc && !!github &&
      q.github.branches.ready(op, doc, github.botId, drafts?.branches);
  };
  await deliverConfigured(
    q,
    (check) => {
      const canPublish: DispatchCheck = (op) => ready(op) && check(op);
      return {
        ready,
        featurePages: true,
        githubIssue:
          (target === undefined || target === "github") && github?.transitions
            ? githubTransitions(
              q,
              github.transitions,
              github.request,
              github.botId,
              canPublish,
              signal,
            )
            : undefined,
        knowledge:
          (target === undefined || target === "confluence") && knowledge
            ? knowledgeDelivery(
              knowledge.ledger,
              {
                ...knowledge,
                send: wrap(knowledge.send),
                canWrite: (op, creating) =>
                  knowledge.canWrite({ ...op }, creating) === true &&
                  canPublish(op),
                canRetain,
              },
              (op) =>
                retainedChecks(
                  q,
                  knowledge.ledger,
                  { ...knowledge, canRetain },
                  op,
                  services.readOpening,
                  signal,
                ),
            )
            : undefined,
        tracking: target !== "github" && tracking
          ? trackingAdapter(tracking.ledger, {
            ...tracking,
            outbox: q.outbox,
            canWrite: (op, creating) => {
              if (tracking.canWrite({ ...op }, creating) !== true) return false;
              if (!canPublish(op)) {
                throw new BeforeDispatch("Tracking authorization changed");
              }
              return true;
            },
          })
          : undefined,
        discord: (target === undefined || target === "discord") && discord
          ? discordDelivery(discord.store, {
            ...discord,
            request: wrap(discord.request),
            reservationCurrent: check,
            canPublish,
            verifyReply: (op, t) =>
              discord.replies
                ? verifyReply(q, op, t, discord.replies, signal)
                : Promise.resolve(false),
            verifyReview: async (op, retain) => {
              if (!formal) return false;
              const current = q.formalWaits.watch(op.issue);
              const valid = await confirmReviewNotice(
                q,
                op.issue,
                op.payload,
                formal,
                signal,
                retain,
              );
              // A superseding sweep cancels the reservation before dispatch.
              // Do not count a failed delivery against the newer review.
              if (!current()) throw new BeforeDispatch("Review sweep changed");
              return valid;
            },
          })
          : undefined,
        question:
          (target === undefined || target === "github") && github?.questions
            ? githubQuestions({ ...github, version, canPublish })
            : undefined,
        proposal: (target === undefined || target === "github") && github
          ? githubPullRequests({
            publications: q.github.publications,
            reviewed: github.drafts?.reviewed ?? (() => null),
            updates: github.drafts?.updates,
            request: github.request,
            botId: github.botId,
            canPublish,
          })
          : undefined,
      };
    },
    signal,
    services.readOpening,
    target,
  );
  // Eligibility may run inside a dispatch transaction. Recheck after it
  // completes before retracting a review whose archive ledger changed.
  for (const issue of checkOrigins) {
    if (signal.aborted || q.modeRevision() !== mode || q.mode() !== "running") {
      break;
    }
    withdrawChangedOrigins(q, issue, mode);
  }
  if (
    (target === undefined || target === "jira") && tracking?.workflow &&
    scope && !signal.aborted && mode === q.modeRevision()
  ) {
    await reconcileWorkflow(
      q,
      tracking.ledger,
      scope,
      tracking.workflow,
      tracking.canWrite,
      services.readOpening,
      signal,
      shutdown,
    );
  }
}
