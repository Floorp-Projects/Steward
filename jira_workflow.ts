import { beforeDeadline } from "./service_deadline.ts";
import type { Queue, Stage } from "./queue.ts";
import { type OpeningReader, verifyOpening } from "./github_content.ts";
import {
  reservationDigest,
  type TrackingLedger,
  validTrackingReceipt,
} from "./tracking_ledger.ts";
import type { Operation } from "./outbox.ts";

type Task = Readonly<{ scope: string; task: string; key: string }>;
export type JiraApproval =
  & Task
  & Readonly<{
    issue: number;
    operation: number;
    revision: number;
    stage: Stage;
    receipt: string;
    approval: string;
    version: string;
    from: string;
    to: string;
    transition: string;
  }>;
export type JiraIntent =
  & JiraApproval
  & Readonly<{ dispatch: string; authority?: string }>;
export type JiraReceipt = {
  kind: "transitioned" | "fenced-absent";
  intent: JiraIntent;
  event: string;
  version: string;
};

// The writer must compare the task, workflow transition and reviewed version
// in the mutation itself. A GET followed by an unconditional POST is insufficient.
// Lookup verifies the exact transition event, not merely the latest status.
// fenced-absent requires proof of permanent rejection, including late arrivals.
export type JiraWorkflow = {
  guarantee: "compare-and-transition";
  readonly authority?: string;
  // May shorten the ten-second preflight and receipt lookup budget.
  readTimeoutMs?: number;
  reviewed: (issue: number) => JiraApproval | null;
  read: (task: Task, signal: AbortSignal) => Promise<
    (Task & {
      status: string;
      version: string;
      available: { id: string; to: string }[];
    }) | null
  >;
  transitionIfUnchanged: (
    intent: JiraIntent,
    signal: AbortSignal,
  ) => Promise<void>;
  lookup: (
    dispatch: string,
    signal: AbortSignal,
  ) => Promise<JiraReceipt | null>;
};
const code = (s: string) =>
  typeof s === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(s);
const id = (s: string) => typeof s === "string" && /^[1-9][0-9]{0,29}$/.test(s);
function matches(expected: JiraIntent, actual: JiraIntent) {
  return !!actual && actual.authority === expected.authority &&
    Object.entries(expected).every(([k, v]) =>
      actual[k as keyof JiraIntent] === v
    );
}
export function validTransition(a: JiraApproval) {
  return code(a.version) && code(a.approval) && id(a.task) && id(a.from) &&
    id(a.to) && a.from !== a.to && id(a.transition);
}
export function validOutcome(
  intent: JiraIntent,
  r: Omit<JiraReceipt, "intent">,
) {
  return code(r.event) && code(r.version) &&
    (r.kind === "fenced-absent" ||
      (r.kind === "transitioned" && r.version !== intent.version));
}
function approved(p: JiraWorkflow, issue: number): JiraIntent | null {
  const a = p.reviewed(issue);
  if (!a || a.issue !== issue || !validTransition(a)) return null;
  const {
    scope,
    task,
    key,
    operation,
    revision,
    stage,
    receipt,
    approval,
    version,
    from,
    to,
    transition,
  } = a;
  return Object.freeze({
    scope,
    task,
    key,
    issue,
    operation,
    revision,
    stage,
    receipt,
    approval,
    version,
    from,
    to,
    transition,
    ...(p.authority === undefined ? {} : { authority: p.authority }),
    dispatch: "Floorp/jira-transition/" + issue + "/" + operation,
  });
}
function bounded<T>(
  signal: AbortSignal,
  fn: (s: AbortSignal) => Promise<T>,
  expiresAt = performance.now() + 10000,
) {
  return beforeDeadline(expiresAt, fn, signal);
}
// Recovery may concern an older stage. Check the acknowledged operation
// and its own history, independently of the current job and latest comment.
function progressFor(q: Queue, ledger: TrackingLedger, intent: JiraIntent) {
  const { issue, operation, scope } = intent;
  const key = "Floorp/jira/" + issue + "/" + operation;
  const step = ledger.get(key);
  if (
    !validTransition(intent) ||
    intent.dispatch !== "Floorp/jira-transition/" + issue + "/" + operation ||
    !step?.result || step.intent.scope !== scope || step.intent.key !== key ||
    step.intent.service !== "jira" ||
    step.intent.issue !== issue || step.intent.serial !== operation ||
    step.result.id !== intent.task || step.result.key !== intent.key ||
    !validTrackingReceipt(step.intent, step.result) ||
    step.result.receipt !== intent.receipt
  ) return null;
  const op = q.jira.progress(intent);
  return op &&
      step.intent.reservation ===
        reservationDigest(step.intent, op.event, op.payload)
    ? op
    : null;
}
export async function reconcileWorkflow(
  q: Queue,
  ledger: TrackingLedger,
  scope: string,
  p: JiraWorkflow,
  canWrite: (op: Operation, creating: boolean) => boolean,
  readOpening: OpeningReader | undefined,
  signal: AbortSignal,
  shutdown = signal,
) {
  const mode = q.modeRevision();
  const stopped = () =>
    signal.aborted || q.modeRevision() !== mode || q.mode() === "emergency";
  if (p.guarantee !== "compare-and-transition" || stopped()) return;
  const budget = p.readTimeoutMs ?? 10000;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10000) return;
  for (const intent of q.jira.pending(scope)) {
    if (stopped()) return;
    if (intent.authority !== p.authority) continue;
    try {
      if (intent.scope !== scope) continue;
      const op = progressFor(q, ledger, intent);
      if (!op) continue;
      const r = await bounded(
        signal,
        (s) => p.lookup(intent.dispatch, s),
        performance.now() + budget,
      );
      if (
        !stopped() && r && matches(intent, r.intent) &&
        validOutcome(intent, r) && progressFor(q, ledger, intent)
      ) q.jira.confirm(intent, r, op);
    } catch { /* No authoritative receipt. Remain read-only. */ }
  }
  if (stopped() || q.mode() !== "running") return;
  for (const row of q.jira.candidates()) {
    if (stopped()) return;
    try {
      const issue = Number(row.issue), intent = approved(p, issue);
      if (
        !intent || intent.operation !== row.id ||
        intent.revision !== row.revision || intent.scope !== scope ||
        intent.stage !== row.stage || intent.receipt !== row.receipt
      ) continue;
      const { task, key } = intent;
      const op = progressFor(q, ledger, intent);
      if (!op || canWrite({ ...op }, false) !== true) continue;
      const deadline = performance.now() + budget;
      const current = await bounded(
        signal,
        (s) => p.read(Object.freeze({ scope, task, key }), s),
        deadline,
      );
      if (
        stopped() || !current || current.scope !== scope ||
        current.task !== task || current.key !== key ||
        current.version !== intent.version || current.status !== intent.from ||
        !Array.isArray(current.available)
      ) continue;
      const transitions = current.available.filter((t) =>
        t.id === intent.transition
      );
      if (transitions.length !== 1 || transitions[0].to !== intent.to) continue;
      const proof = q.openingProof(issue);
      if (
        proof &&
        !await bounded(
          signal,
          (s) => verifyOpening(q, proof, readOpening, s),
          deadline,
        )
      ) {
        continue;
      }
      // Recheck synchronous evidence under the SQLite writer. Waiting for
      // another process must not extend the lifetime of the remote read.
      const stillApproved = () => {
        if (stopped() || shutdown.aborted || performance.now() >= deadline) {
          return false;
        }
        const latest = approved(p, issue);
        return !!latest && matches(intent, latest) &&
          canWrite({ ...op }, false) === true &&
          !!progressFor(q, ledger, intent) && !stopped() && !shutdown.aborted &&
          performance.now() < deadline;
      };
      if (
        q.jira.claim(intent, mode, op, stillApproved) && stillApproved()
      ) {
        await bounded(shutdown, (s) => p.transitionIfUnchanged(intent, s));
      }
    } catch {
      /* Subsequent passes reconcile a durable claim, never repeat it. */
    }
  }
}
