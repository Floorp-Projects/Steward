import type { Queue, Stage } from "./queue.ts";
import { type OpeningReader, verifyOpening } from "./github_content.ts";
import { reservationDigest, type TrackingLedger } from "./tracking_ledger.ts";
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
export type JiraIntent = JiraApproval & Readonly<{ dispatch: string }>;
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
  return !!actual &&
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
    dispatch: "Floorp/jira-transition/" + issue + "/" + operation,
  });
}
async function bounded<T>(
  signal: AbortSignal,
  fn: (s: AbortSignal) => Promise<T>,
  expiresAt = performance.now() + 10000,
) {
  signal.throwIfAborted();
  if (performance.now() >= expiresAt) {
    throw Error("Jira workflow deadline expired");
  }
  const timeout = new AbortController(),
    s = AbortSignal.any([signal, timeout.signal]);
  const stop = Promise.withResolvers<never>();
  const abort = () => stop.reject(Error("Jira workflow interrupted"));
  s.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => timeout.abort(),
    Math.max(0, Math.ceil(expiresAt - performance.now())),
  );
  try {
    const result = await Promise.race([fn(s), stop.promise]);
    if (performance.now() >= expiresAt) timeout.abort();
    s.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    s.removeEventListener("abort", abort);
  }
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
    try {
      const r = await bounded(
        signal,
        (s) => p.lookup(intent.dispatch, s),
        performance.now() + budget,
      );
      if (
        !stopped() && r && matches(intent, r.intent) && validOutcome(intent, r)
      ) q.jira.confirm(intent, r);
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
      const { task, key, operation } = intent;
      const step = ledger.get("Floorp/jira/" + issue + "/" + operation);
      if (
        !step?.result || step.intent.scope !== scope ||
        step.intent.service !== "jira" ||
        step.intent.issue !== issue || step.intent.serial !== operation ||
        step.result.id !== task ||
        step.result.key !== key || step.result.receipt !== intent.receipt
      ) continue;
      const op = q.jira.progress(issue, operation);
      if (
        !op ||
        step.intent.reservation !==
          reservationDigest(step.intent, op.event, op.payload) ||
        canWrite({ ...op }, false) !== true
      ) continue;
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
      const latest = approved(p, issue);
      if (
        !latest || !matches(intent, latest) ||
        canWrite({ ...op }, false) !== true || stopped() ||
        performance.now() >= deadline
      ) continue;
      if (q.jira.claim(intent, mode, op)) {
        await bounded(shutdown, (s) => p.transitionIfUnchanged(intent, s));
      }
    } catch {
      /* Subsequent passes reconcile a durable claim, never repeat it. */
    }
  }
}
