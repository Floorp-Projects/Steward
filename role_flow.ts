import { quotaHold } from "./stop_policy.ts";
import { reuseFor, type ReusePolicy } from "./knowledge_reuse.ts";
import type { Transport } from "./acp.ts";
import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { holdForConflict } from "./knowledge.ts";
import type { Job, Queue } from "./queue.ts";
import { type Question, type Role, sequence } from "./role_ledger.ts";
import { defaults, key, type Worker } from "./worker.ts";
import {
  type WorkspaceHandoff,
  workspaceHandoff,
} from "./workspace_handoff.ts";

interface Assignment {
  issue: number;
  attempt: number;
  role: Role;
  actor: number;
  head: string | null;
  decisionId: number | null;
  reuseDigest?: string;
}
interface Request extends Assignment {
  run: string;
  session: string;
}
type Finding =
  | { outcome: "question"; question: Question }
  | { outcome: "conflict"; pair: Parameters<typeof holdForConflict>[3] }
  | { outcome: "eligible"; role: "triage" }
  | {
    outcome: "investigated";
    role: "investigate";
    specification: string;
    implementation: string;
    baseline: unknown;
  }
  | { outcome: "changed"; role: "implement"; sha: string; diff: string }
  | {
    outcome: "verified";
    role: "verify";
    passed: string[];
    regressionPassed: true;
    evidence: string;
  }
  | {
    outcome: "approved";
    role: "review";
    unresolvedMajor: 0;
    proposal: Record<string, unknown>;
  };

export type RoleEvidence = Request & { receipt: string } & Finding;
export interface RoleDriver {
  cwd: string;
  report: string;
  checkpoint: string;
  handoff?: WorkspaceHandoff;
  reuse?: ReusePolicy;
  signal: AbortSignal;
  // Bounds the whole flow, including providers that ignore cancellation.
  timeoutMs?: number;
  // Canonical identities from the trusted supervisor. The transport must
  // enforce the assignment and mount the pinned head read-only for checks.
  actors: Readonly<Record<Role, number>>;
  quotaAvailable(assignment: Readonly<Assignment>): boolean;
  open(assignment: Readonly<Assignment>): Transport;
  // Independent control-plane evidence. Never parse the model response as
  // a receipt. Missing evidence is a hold, not a vote or a successful test.
  inspect(
    request: Readonly<Request>,
    signal: AbortSignal,
  ): Promise<RoleEvidence | null>;
}
export type FlowState = "qa" | "blocked" | "stopping" | "inactive" | "busy";

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}
function matches(
  expected: Request,
  proof: RoleEvidence | null,
): proof is RoleEvidence {
  return !!proof && proof.reuseDigest === expected.reuseDigest &&
    proof.run === expected.run &&
    proof.issue === expected.issue && proof.attempt === expected.attempt &&
    proof.role === expected.role && proof.session === expected.session &&
    proof.actor === expected.actor && proof.head === expected.head &&
    proof.decisionId === expected.decisionId && text(proof.receipt);
}
function question(input: Question): Question | null {
  if (
    !["specification", "compatibility", "retirement", "downstream"].includes(
      input?.kind,
    ) ||
    !Array.isArray(input.options) || input.options.length < 2
  ) return null;
  const options = [];
  const choices = new Set<string>();
  for (const option of input.options) {
    if (
      !text(option?.proposal) || !text(option.impact) ||
      choices.has(option.proposal.trim())
    ) return null;
    choices.add(option.proposal.trim());
    options.push({ proposal: option.proposal, impact: option.impact });
  }
  return { kind: input.kind, options };
}

// A successful run only requests formal QA. It cannot mark QA passed,
// authorize publication, or recover a different worker's generation.
export async function runRoleFlow(
  q: Queue,
  worker: Worker,
  claim: Job,
  driver: RoleDriver,
): Promise<FlowState> {
  const startedAt = performance.now();
  const job = { ...claim }, generation = key(job);
  const { issue, attempt } = job;
  const { cwd, handoff, reuse } = driver;
  let selectedNote: ReturnType<typeof reuseFor> = null;
  let report = driver.report;
  // Never discard a prior reviewed checkpoint if preparation or restore fails.
  let checkpoint = job.checkpoint?.startsWith("checkpoint/")
    ? job.checkpoint
    : driver.checkpoint;
  const timeoutMs = driver.timeoutMs ?? defaults.seconds * 1000;
  const actors = { ...driver.actors };
  const active = () => q.roles.active(job) && worker.owns(generation);
  function state(): FlowState {
    const current = q.get(issue);
    if (current?.attempt !== attempt) return "inactive";
    if (current.stage === "blocked" || current.stage === "qa") {
      return current.stage;
    }
    return q.stopPlan(job) ? "stopping" : "inactive";
  }
  function hold(
    reason: string,
    type?: "spec" | "interrupted" | "quota",
  ): FlowState {
    if (q.roles.active(job) && !worker.lifetime(generation).aborted) {
      worker.stop(
        job,
        text(checkpoint) ? checkpoint : job.checkpoint ?? generation,
        {
          stage: "blocked",
          hold: type,
          reason,
        },
      );
    }
    return state();
  }
  if (!active()) return "inactive";
  const run = crypto.randomUUID();
  if (!q.roles.begin(job, run)) return active() ? "busy" : "inactive";
  if (job.checkpoint?.startsWith("checkpoint/") && !handoff) {
    return hold("workspace handoff unavailable");
  }
  const prior = q.roles.latestQuestion(issue);
  if (prior && !prior.decision) return hold(prior.reason, "spec");
  if (
    !text(checkpoint) || !text(report) || !text(cwd) || !cwd.startsWith("/") ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 ||
    timeoutMs > defaults.seconds * 1000 ||
    !sequence.every((r) => Number.isSafeInteger(actors[r]) && actors[r] > 0) ||
    actors.implement === actors.verify || actors.implement === actors.review
  ) return hold("invalid role assignment");
  const decision = prior?.decision;
  const selected = decision && prior?.question.options[decision.choice];
  let head: string | null = null;
  let criteria: string[] = [], diff = "", evidence = "";
  const deadline = new AbortController();
  const signal = AbortSignal.any([
    driver.signal,
    worker.lifetime(generation),
    deadline.signal,
  ]);
  const cancelled = Promise.withResolvers<null>();
  const abort = () => cancelled.resolve(null);
  if (signal.aborted) return hold("role flow cancelled", "interrupted");
  // The first manager observation and ledger lookup consume the same
  // elapsed-time budget as the rest of this assignment.
  const now = performance.now();
  const expiresAt = Math.min(
    startedAt + timeoutMs,
    now + worker.remainingMs(generation),
  );
  if (now >= expiresAt) return hold("role flow timed out", "interrupted");
  let restoring = false;
  const timer = setTimeout(() => deadline.abort(), Math.ceil(expiresAt - now));
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (const role of sequence) {
      if (!active()) return hold("workspace owner unconfirmed");
      signal.throwIfAborted();
      if (
        (role === "verify" || role === "review") &&
        (!head || q.roles.authored(actors[role], head))
      ) return hold("independent checker required");
      if (role === "investigate" && reuse) {
        selectedNote = reuseFor(q, job, actors.investigate, reuse);
        if (!selectedNote) {
          return hold("knowledge authorization unavailable", "interrupted");
        }
      }
      const context = role === "investigate" ? selectedNote : null;
      const assignment: Assignment = Object.freeze({
        issue,
        attempt,
        role,
        actor: actors[role],
        head,
        decisionId: decision?.id ?? null,
        ...(context ? { reuseDigest: context.reference.digest } : {}),
      });
      const checkDeadline = () => {
        if (performance.now() >= expiresAt || !worker.remainingMs(generation)) {
          deadline.abort();
        }
        signal.throwIfAborted();
      };
      const localGuard = (reportingConflict = false) => {
        checkDeadline();
        let available = false;
        try {
          available = driver.quotaAvailable(assignment) === true;
        } catch { /* Missing quota evidence cannot authorize another call. */ }
        if (!available) {
          hold(quotaHold.reason, quotaHold.hold);
          throw Error("Quota unavailable");
        }
        if (
          prior && q.roles.latestQuestion(issue)?.decision?.id !== decision?.id
        ) {
          hold(prior.reason, "spec");
          throw Error("Decision expired");
        }
        signal.throwIfAborted();
        if (
          !reportingConflict && reuse && selectedNote &&
          reuseFor(q, job, actors.investigate, reuse)?.reference.digest !==
            selectedNote.reference.digest
        ) {
          hold("knowledge authorization changed", "interrupted");
          throw Error("Source changed");
        }
        checkDeadline();
        if (!q.roles.active(job)) throw Error("Inactive generation");
      };
      const guard = (reportingConflict = false) => {
        checkDeadline();
        // Inventory can block on the manager. Never carry a grant sampled
        // before that exchange into the next role, prompt or QA handoff.
        if (!active()) throw Error("Inactive generation");
        localGuard(reportingConflict);
      };
      if (role === "triage" && handoff) {
        restoring = true;
        const restore = workspaceHandoff(q, job, handoff, signal, guard);
        const priorWork = await Promise.race([
          restore.restore(),
          cancelled.promise,
        ]);
        guard();
        restoring = false;
        if (priorWork) report = JSON.stringify({ report, priorWork });
      }
      const task = {
        singleUse: !!context,
        report,
        criteria: JSON.stringify({
          criteria,
          selected,
          approvedKnowledge: context?.context,
        }),
        diff,
        evidence,
      };
      localGuard();
      const result = await worker.runACP(
        job,
        role,
        () => {
          // Worker.runACP does its own owner check before opening.
          localGuard();
          return driver.open(assignment);
        },
        cwd,
        task,
        signal,
        true,
        guard,
      );
      if (!result) return state();
      guard();
      const request: Request = Object.freeze({
        ...assignment,
        run,
        session: result.session,
      });
      const proof = await Promise.race([
        driver.inspect(request, signal),
        cancelled.promise,
      ]);
      // A contradiction may itself have superseded the grant. Only allow
      // recording that hold here, never another prompt or a successful result.
      guard(proof?.outcome === "conflict");
      if (!matches(request, proof)) return hold("role evidence unconfirmed");
      const stamp = {
        role,
        outcome: proof.outcome,
        decisionId: request.decisionId,
        session: request.session,
        actor: request.actor,
        receipt: proof.receipt,
      };
      if (proof.outcome === "conflict") {
        if (
          (selectedNote &&
            proof.pair.approved !== selectedNote.reference.note) ||
          !q.roles.record(job, run, { ...stamp, reuse: context?.reference })
        ) {
          return hold("invalid conflict receipt");
        }
        const result = holdForConflict(q, worker, job, proof.pair, checkpoint);
        return result === "ignored"
          ? hold("invalid knowledge reference")
          : state();
      }
      if (proof.outcome === "question") {
        const pending = question(proof.question);
        if (
          !pending ||
          !q.roles.record(job, run, {
            ...stamp,
            question: pending,
            reuse: selectedNote?.reference,
          })
        ) {
          return hold("invalid decision request");
        }
        return hold(q.roles.latestQuestion(issue)!.reason, "spec");
      }
      switch (role) {
        case "triage":
          if (
            proof.outcome !== "eligible" || !q.roles.record(job, run, stamp)
          ) {
            return hold("triage incomplete");
          }
          break;
        case "investigate": {
          if (
            proof.outcome !== "investigated" || !text(proof.specification) ||
            !text(proof.implementation) ||
            !q.roles.record(job, run, {
              ...stamp,
              reuse: context?.reference,
              specification: proof.specification,
              implementation: proof.implementation,
            }) || !recordBaseline(q, job, proof.baseline)
          ) return hold("investigation incomplete");
          const baseline = q.caseRecord(job, "baseline");
          if (baseline?.reproduced !== true) {
            return hold("reproduction unconfirmed");
          }
          criteria = baseline.criteria as string[];
          break;
        }
        case "implement":
          if (
            proof.outcome !== "changed" || !text(proof.sha) ||
            !/^[0-9a-f]{40}$/.test(proof.sha) ||
            !text(proof.diff) ||
            !q.roles.record(job, run, { ...stamp, sha: proof.sha })
          ) return hold("change unconfirmed");
          head = proof.sha;
          diff = proof.diff;
          if (handoff) {
            const save = workspaceHandoff(q, job, handoff, signal, guard);
            const ref = await Promise.race([save.save(), cancelled.promise]);
            if (!ref) return hold("workspace checkpoint unconfirmed");
            checkpoint = ref;
            guard();
          }
          break;
        case "verify":
          if (
            !head || proof.outcome !== "verified" ||
            proof.regressionPassed !== true ||
            !text(proof.evidence) || !Array.isArray(proof.passed) ||
            criteria.length !== proof.passed.length ||
            !criteria.every((item, i) => item === proof.passed[i]) ||
            !q.roles.record(job, run, { ...stamp, sha: head })
          ) return hold("verification incomplete");
          evidence = proof.evidence;
          break;
        case "review":
          if (
            !head || proof.outcome !== "approved" ||
            proof.unresolvedMajor !== 0 ||
            proof.proposal?.sha !== head ||
            !q.roles.record(job, run, { ...stamp, sha: head }) ||
            !recordProposal(q, job, proof.proposal)
          ) return hold("review incomplete");
          guard();
          submitProposal(q, worker, job, checkpoint);
          return state();
      }
    }
    return hold("role sequence incomplete");
  } catch {
    return deadline.signal.aborted
      ? hold("role flow timed out", "interrupted")
      : signal.aborted
      ? hold("role flow cancelled", "interrupted")
      : restoring && job.checkpoint?.startsWith("checkpoint/")
      ? hold("workspace restore unconfirmed", "interrupted")
      : hold("role execution unconfirmed");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
