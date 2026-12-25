import { type ActorDirectory, actorIndex } from "./formal_actors.ts";
import { type Archive, type Plan, schedule } from "./actions.ts";
import {
  formalExpired,
  type FormalFacts,
  type FormalSources,
  type Review,
  type Verification,
} from "./formal_qa.ts";
import { type Queue, REPO } from "./queue.ts";

type Case = Plan["cases"][number];
type Change = FormalFacts["change"];
type Subject = Pick<Change, "repo" | "issue" | "pr" | "sha">;
type Origin = { authority: string; workflow: string };
type Pin = Pick<Plan, "runId" | "attempt">;
type Artifact = FormalFacts["qa"]["artifacts"][number];
export type FormalTarget = Readonly<{
  pr: number;
  sha: string;
  attempt: number;
  modeRevision: number;
  merged?: boolean;
  currentSweep?: () => boolean;
  validUntil?: number;
  // Local monotonic deadline of this sweep, never sent to a provider.
  expiresAt?: number;
}>;

// Normalized, independently approved operator input. No assumptions about
// the external workflow's file format, names, issuer or artifact layout.
export interface Definition extends Subject {
  enabled: true;
  revision: string;
  base: string;
  diffDigest: string;
  version: string;
  build: string;
  qa: Origin;
  checks: (Origin & { name: string })[];
  cases: (Case & { source: string; sourceDigest: string })[];
  excluded: Plan["excluded"];
  criteria: { criterion: string; caseIndex: number }[];
  regression: { reference: string; caseIndex: number };
}
export type Selector = Subject & Origin & {
  revision: string;
  check: string | null;
};
export type ExecutionRef = Selector & Pin;
export type Execution = ExecutionRef & {
  mode: FormalFacts["qa"]["mode"];
  status: FormalFacts["qa"]["conclusion"];
};
export type Metadata = Pick<Artifact, "id" | "digest" | "version" | "build">;
type PullState =
  & Subject
  & { complete: true; validUntil?: number }
  & ({ status: "clear" } | { status: "merged" } | {
    status: "conflict" | "changes-requested";
    eventId: number;
  });
export type CaseFileRef = Readonly<Subject & { path: string }>;
type Timed<T> = T & { validUntil?: number };
export interface SchedulingInputs {
  readonly collectorDigest?: string;
  // The deployed GitHub reader resolves numeric IDs from operator bindings.
  // Labels and policy revisions alone do not establish the execution source.
  workflowIdentity?(
    selector: Readonly<Selector>,
  ):
    | Readonly<
      { repositoryId: number; headRepositoryId: number; workflowId: number }
    >
    | undefined;
  caseFile(
    file: CaseFileRef,
    signal: AbortSignal,
  ): Promise<(CaseFileRef & { bytes: Uint8Array }) | null>;
  // A complete current observation, independent of webhook content. A closed,
  // unresolved or unreadable PR must not be reported as clear.
  pullState?(issue: number, signal: AbortSignal): Promise<PullState | null>;
  // Per-read deadline, including transports that do not honour cancellation.
  timeoutMs?: number;
  change(
    issue: number,
    signal: AbortSignal,
  ): Promise<Timed<Change>>;
  definition(
    issue: number,
    signal: AbortSignal,
  ): Promise<Timed<Definition> | null>;
  // The authority supplies the complete lineage for this selector, including
  // pending and unsuccessful attempts. An incomplete page cannot establish latest.
  runs(
    selector: Readonly<Selector>,
    signal: AbortSignal,
    // Retire stale attempts before waiting on another registry page.
    observePage?: (executions: readonly Execution[]) => void,
  ): Promise<Timed<{ complete: boolean; executions: Execution[] }>>;
}
export interface FormalInputs extends SchedulingInputs {
  // Omit only for sources already using one canonical actor namespace.
  actors?(issue: number, signal: AbortSignal): Promise<ActorDirectory | null>;
  verification(
    issue: number,
    signal: AbortSignal,
  ): Promise<(Verification & { validUntil?: number }) | null>;
  review(
    issue: number,
    signal: AbortSignal,
  ): Promise<(Review & { validUntil?: number }) | null>;
  results(
    run: Readonly<ExecutionRef>,
    signal: AbortSignal,
  ): Promise<Timed<ExecutionRef & { artifacts: Artifact[] }> | null>;
  // The result payload may not select an arbitrary file for download.
  // Resolve IDs, membership and expected digests through an independent index.
  index(
    run: Readonly<ExecutionRef>,
    signal: AbortSignal,
  ): Promise<
    Timed<ExecutionRef & { entries: (Metadata & { cases: Case[] })[] }> | null
  >;
  original(
    run: Readonly<ExecutionRef>,
    id: number,
    signal: AbortSignal,
  ): Promise<(ExecutionRef & Metadata & { bytes: Uint8Array }) | null>;
}

function ensure(value: unknown): asserts value {
  if (!value) throw Error("Unconfirmed formal QA input");
}
async function readBounded<T>(
  source: SchedulingInputs,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>,
) {
  signal.throwIfAborted();
  const timeout = source.timeoutMs ?? 30000;
  ensure(positive(timeout) && timeout <= 2147483647);
  const expiresAt = performance.now() + timeout;
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const stopped = Promise.withResolvers<never>();
  const interrupt = () => stopped.reject(Error("Formal QA read interrupted"));
  combined.addEventListener("abort", interrupt, { once: true });
  const timer = setTimeout(() => deadline.abort(), timeout);
  try {
    const pending = Promise.resolve().then(() => {
      if (performance.now() >= expiresAt) deadline.abort();
      combined.throwIfAborted();
      return load(combined);
    });
    const value = await Promise.race([pending, stopped.promise]);
    // A synchronous reader can block the timer and resolve in a microtask.
    if (performance.now() >= expiresAt) deadline.abort();
    combined.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", interrupt);
  }
}
function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
function text(value: string) {
  return typeof value === "string" && !!value.trim();
}
const systems = ["windows", "macos", "linux"] as const;
const sameSubject = (a: Subject, b: Subject) =>
  a.repo === b.repo && a.issue === b.issue && a.pr === b.pr && a.sha === b.sha;
export const sameSelector = (a: Selector, b: Selector) =>
  sameSubject(a, b) && a.authority === b.authority &&
  a.workflow === b.workflow &&
  a.check === b.check && a.revision === b.revision;
const sameRun = (a: ExecutionRef, b: ExecutionRef) =>
  sameSelector(a, b) && a.runId === b.runId && a.attempt === b.attempt;
const order = (a: Pin, b: Pin) => a.runId - b.runId || a.attempt - b.attempt;
const pin = ({ runId, attempt }: Pin) => ({ runId, attempt });
const caseKey = ({ os, name }: Case) => os + "/" + name;

function eligible(q: Queue, issue: number) {
  const job = q.get(issue);
  return job && (job.stage === "qa" || job.stage === "review") && !job.hold &&
      q.mode() !== "emergency" && !q.github.restricted(issue)
    ? job
    : null;
}
function policy(
  q: Queue,
  issue: number,
  change: Change,
  d: Definition | null,
  source: SchedulingInputs,
) {
  const job = eligible(q, issue);
  ensure(job);
  const baseline = q.caseRecord(job, "baseline"),
    proposal = q.caseRecord(job, "proposal");
  ensure(
    d?.enabled === true && d.repo === REPO && d.issue === issue &&
      positive(d.pr) && d.sha === job.sha && sameSubject(d, change) &&
      d.base === change.base && d.diffDigest === change.diffDigest &&
      /^[a-f0-9]{40}$/.test(d.base) && d.base !== d.sha &&
      /^sha256:[a-f0-9]{64}$/.test(d.diffDigest) &&
      text(d.revision) && text(d.version) && text(d.build),
  );
  const criteria = baseline?.criteria;
  const valid = (index: number) =>
    Number.isSafeInteger(index) && index >= 0 && index < d.cases.length;
  ensure(
    baseline?.reproduced === true && Array.isArray(criteria) &&
      criteria.length > 0 &&
      Array.isArray(d.criteria) && d.criteria.length === criteria.length &&
      criteria.every((criterion, i) =>
        d.criteria[i].criterion === criterion && valid(d.criteria[i].caseIndex)
      ) &&
      proposal?.sha === job.sha && text(d.regression.reference) &&
      d.regression.reference === proposal.regression &&
      valid(d.regression.caseIndex),
  );
  ensure(
    Array.isArray(d.cases) && d.cases.length > 0 &&
      new Set(d.cases.map(caseKey)).size === d.cases.length &&
      Array.from(d.cases).every((c) =>
        systems.includes(c.os) && text(c.name) && text(c.source)
      ),
  );
  const excluded: Plan["excluded"] = {};
  for (const os of systems) {
    if (d.cases.some((c) => c.os === os)) ensure(d.excluded[os] === undefined);
    else {
      ensure(text(d.excluded[os]!));
      excluded[os] = d.excluded[os];
    }
  }
  ensure(
    Array.isArray(d.checks) && d.checks.length > 0 &&
      new Set(d.checks.map((c) => c.name)).size === d.checks.length,
  );
  const { repo, pr, sha, revision } = d;
  function select({ authority, workflow }: Origin, check: string | null) {
    ensure(
      text(authority) && text(workflow) && (check === null || text(check)),
    );
    return Object.freeze({
      repo,
      issue,
      pr,
      sha,
      revision,
      authority,
      workflow,
      check,
    });
  }
  const qa = select(d.qa, null);
  const checks = d.checks.map((c) => select(c, c.name));
  const cases = d.cases.map(({ os, name }) => ({ os, name }));
  // Pin the normalized definition even when the visible plan is identical.
  // Keep the source paths and the decision text outside the shared history.
  const identities = source.workflowIdentity
    ? [qa, ...checks].map((selector) => {
      const ids = source.workflowIdentity!(selector);
      ensure(
        ids && positive(ids.repositoryId) && positive(ids.headRepositoryId) &&
          positive(ids.workflowId),
      );
      return [ids.repositoryId, ids.headRepositoryId, ids.workflowId];
    })
    : undefined;
  const collector = source.collectorDigest;
  ensure(
    collector === undefined ||
      typeof collector === "string" && /^sha256:[0-9a-f]{64}$/.test(collector),
  );
  const commitment = JSON.stringify([
    d.base,
    d.diffDigest,
    qa,
    checks,
    d.version,
    d.build,
    cases,
    excluded,
    d.cases.map((c) => [c.source, c.sourceDigest]),
    d.criteria.map((c) => [c.criterion, c.caseIndex]),
    d.regression.reference,
    d.regression.caseIndex,
    ...(identities ? [identities] : []),
    ...(collector ? [collector] : []),
  ]);
  return { d, qa, checks, cases, excluded, commitment };
}

class UnverifiedCase extends Error {}
export function casePath(path: string) {
  return typeof path === "string" && /^_qa\/[^/\\\p{Cc}]+\.yaml$/u.test(path);
}
async function verifyCases(
  source: SchedulingInputs,
  d: Definition,
  signal: AbortSignal,
) {
  const files = new Map<string, string>();
  try {
    // An explicit regression path is part of the approved proposal.
    // A byte-identical sibling file is not evidence for that case.
    const { reference, caseIndex } = d.regression;
    if (reference.trim().startsWith("_qa/")) {
      ensure(casePath(reference) && d.cases[caseIndex].source === reference);
    }
    for (const c of d.cases) {
      ensure(
        casePath(c.source) && typeof c.sourceDigest === "string" &&
          /^sha256:[a-f0-9]{64}$/.test(c.sourceDigest),
      );
      ensure(!files.has(c.source) || files.get(c.source) === c.sourceDigest);
      files.set(c.source, c.sourceDigest);
    }
    for (const [path, digest] of files) {
      const { repo, issue, pr, sha } = d;
      const ref = Object.freeze({ repo, issue, pr, sha, path });
      const file = await readBounded(
        source,
        signal,
        (s) => source.caseFile(ref, s),
      );
      ensure(
        file && sameSubject(file, ref) && file.path === path &&
          file.bytes instanceof Uint8Array && file.bytes.length > 0,
      );
      const bytes = file.bytes.slice();
      ensure(new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim());
      ensure(
        "sha256:" +
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
              .toHex() === digest,
      );
    }
  } catch {
    throw new UnverifiedCase();
  }
}

// Carry observation lifetimes outside the stable case and decision digests.
// A later renewal cannot extend an earlier observation in this collection.
function evidenceWindow() {
  const window: { validUntil?: number; expiresAt?: number } = {};
  function retain(value: { validUntil?: number } | null) {
    const until = value?.validUntil;
    if (until === undefined) return;
    ensure(positive(until));
    window.validUntil = Math.min(window.validUntil ?? Infinity, until);
    window.expiresAt = Math.min(
      window.expiresAt ?? Infinity,
      performance.now() + (until - Date.now()),
    );
    ensure(!formalExpired(window));
  }
  return { window, retain };
}
async function latest(
  source: SchedulingInputs,
  selector: Selector,
  signal: AbortSignal,
  retain: ReturnType<typeof evidenceWindow>["retain"],
) {
  const history = structuredClone(
    await readBounded(source, signal, (s) => source.runs(selector, s)),
  );
  retain(history);
  ensure(history.complete === true && Array.isArray(history.executions));
  let winner: Execution | undefined;
  const seen = new Set<string>();
  for (const r of history.executions) {
    ensure(
      sameSelector(r, selector) && positive(r.runId) && positive(r.attempt),
    );
    const key = r.runId + "/" + r.attempt;
    ensure(!seen.has(key));
    seen.add(key);
    if (!winner || order(r, winner) > 0) winner = r;
  }
  ensure(
    winner && winner.mode === "enforce" &&
      ["passed", "pending", "failed"].includes(winner.status),
  );
  return { ...selector, ...pin(winner), status: winner.status };
}

export async function readPullState(
  issue: number,
  target: FormalTarget,
  source: SchedulingInputs,
  signal: AbortSignal,
) {
  const load = source.pullState;
  ensure(
    load &&
      !formalExpired(target),
  );
  const state = structuredClone(
    await readBounded(source, signal, (s) => load.call(source, issue, s)),
  );
  ensure(
    !formalExpired(target) &&
      state?.complete === true &&
      (state.validUntil === undefined ||
        (positive(state.validUntil) && state.validUntil > Date.now())) &&
      sameSubject(state, { repo: REPO, issue, sha: target.sha, pr: target.pr }),
  );
  ensure(
    state.status === "clear" || state.status === "merged" ||
      ((state.status === "changes-requested" || state.status === "conflict") &&
        positive(state.eventId)),
  );
  return state;
}

// Do not extend an earlier grant when re-reading the same PR.
export function bindPullWindow(
  target: FormalTarget,
  state: PullState,
): FormalTarget {
  if (state.validUntil === undefined) return target;
  const validUntil = Math.min(target.validUntil ?? Infinity, state.validUntil);
  return {
    ...target,
    validUntil,
    expiresAt: Math.min(
      target.expiresAt ?? Infinity,
      performance.now() + (validUntil - Date.now()),
    ),
  };
}

async function readPlan(
  q: Queue,
  issue: number,
  source: SchedulingInputs,
  signal: AbortSignal,
  target?: FormalTarget,
) {
  const { window, retain } = evidenceWindow();
  function bound() {
    ensure(!formalExpired(window));
    const job = eligible(q, issue);
    ensure(job);
    if (!target) return;
    ensure(
      !formalExpired(target) &&
        job.attempt === target.attempt && job.sha === target.sha &&
        q.mode() === "running" && q.modeRevision() === target.modeRevision &&
        q.dashboardPublications(issue)[0]?.publication === target.pr,
    );
  }
  signal.throwIfAborted();
  bound();
  const [change, definition] = await Promise.all([
    readBounded(source, signal, (s) => source.change(issue, s)).then((v) =>
      structuredClone(v)
    ),
    readBounded(source, signal, (s) => source.definition(issue, s)).then((v) =>
      structuredClone(v)
    ),
  ]);
  retain(change);
  retain(definition);
  delete change.validUntil;
  // A second PR can legitimately point at the same SHA. Its approvals
  // cannot be borrowed for the Steward-owned PR recorded in the outbox.
  if (target) {
    ensure(change.pr === target.pr && change.sha === target.sha);
    const pull = await readPullState(issue, target, source, signal);
    ensure(pull.status === (target.merged ? "merged" : "clear"));
    target = bindPullWindow(target, pull);
    bound();
  }
  const input = policy(q, issue, change, definition, source);
  const { d, cases, excluded } = input;
  await verifyCases(source, d, signal);
  bound();
  const [qa, required] = await Promise.all([
    latest(source, input.qa, signal, retain).catch(() => null),
    Promise.all(
      input.checks.map((s) =>
        latest(source, s, signal, retain).catch(() => null)
      ),
    ),
  ]);
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input.commitment),
  );
  signal.throwIfAborted();
  bound();
  ensure(eligible(q, issue)?.sha === d.sha);
  const checks = required.filter((r) => r !== null).map((r) => ({
    repo: REPO,
    sha: d.sha,
    name: r.check!,
    status: r.status,
    ...pin(r),
  }));
  const plan = {
    enabled: true,
    sha: d.sha,
    version: d.version,
    build: d.build,
    cases,
    excluded,
    required: input.checks.map((c) => c.check!),
    checkRuns: Object.fromEntries(checks.map((c) => [c.name, pin(c)])),
    definitionDigest: "sha256:" + new Uint8Array(hash).toHex(),
  };
  return {
    change,
    plan,
    checks,
    complete: checks.length === input.checks.length,
    selector: input.qa,
    window,
    pullWindow: target
      ? {
        ...target,
        validUntil: Math.min(
          target.validUntil ?? Infinity,
          window.validUntil ?? Infinity,
        ),
        expiresAt: Math.min(
          target.expiresAt ?? Infinity,
          window.expiresAt ?? Infinity,
        ),
      }
      : undefined,
    qa,
    d,
  };
}

// Trusted scheduling only. Reading results never changes a workflow pin.
export async function syncFormalPlan(
  q: Queue,
  issue: number,
  source: SchedulingInputs,
  signal: AbortSignal,
  target?: FormalTarget,
  retainWindow?: (value: FormalTarget) => void,
) {
  const revision = q.revision(issue), mode = q.modeRevision();
  try {
    const { plan, complete, checks, qa, pullWindow, window } = await readPlan(
      q,
      issue,
      source,
      signal,
      target,
    );
    if (pullWindow) retainWindow?.(pullWindow);
    if (
      signal.aborted || formalExpired(window) ||
      (pullWindow && formalExpired(pullWindow)) ||
      q.modeRevision() !== mode ||
      q.revision(issue) !== revision
    ) return "ignored";
    const guard = {
      revision,
      modeRevision: mode,
      signal,
      currentSweep: target?.currentSweep,
      expiresAt: pullWindow?.expiresAt ?? window.expiresAt,
      validUntil: pullWindow?.validUntil ?? window.validUntil,
    };
    const expected = q.get(issue)?.expected;
    const prior = expected
      ? q.plan(issue, expected) as Plan | undefined
      : undefined;
    if (qa && (!prior || order(qa, prior) > 0)) {
      // Record even an incomplete first or subsequent observation. The
      // queue holds it separately until all pins are available together.
      const scheduled = schedule(q, issue, { ...plan, ...pin(qa) }, guard);
      return !complete ? "unavailable" : scheduled ? "scheduled" : "ignored";
    }
    // An unavailable or delayed QA history cannot erase a separately
    // confirmed CI rerun. Only compare pins under the same approved policy.
    ensure(expected && prior && prior.sha === plan.sha && prior.checkRuns);
    const sameQA = qa && order(qa, prior) === 0;
    if (prior.definitionDigest !== plan.definitionDigest) {
      if (sameQA) {
        q.invalidateFormalReview(
          issue,
          expected,
          revision,
          mode,
          "QA policy changed",
          target?.currentSweep,
        );
      }
      return "unavailable";
    }
    let stale = !sameQA;
    let withdrawn = sameQA && qa.status !== "passed";
    const changes = checks.filter((check) => {
      const previous = prior.checkRuns?.[check.name];
      ensure(previous);
      const cmp = order(check, previous);
      if (cmp < 0) stale = true;
      if (cmp === 0 && check.status !== "passed") withdrawn = true;
      return cmp > 0;
    });
    if (
      changes.length &&
      !q.advanceChecks(
        issue,
        expected,
        prior.sha,
        changes.map((check) => ({
          name: check.name,
          prior: prior.checkRuns![check.name]!,
          next: pin(check),
        })),
        guard,
      )
    ) return "ignored";
    if (!changes.length && withdrawn) {
      q.invalidateFormalReview(
        issue,
        expected,
        revision,
        mode,
        "formal checks no longer passing",
        target?.currentSweep,
      );
    }
    if (!complete || stale) return "unavailable";
    return changes.length ? "scheduled" : "current";
  } catch (error) {
    if (
      error instanceof UnverifiedCase && !signal.aborted &&
      q.modeRevision() === mode && q.revision(issue) === revision
    ) {
      const expected = q.get(issue)?.expected;
      if (expected) {
        q.invalidateFormalReview(
          issue,
          expected,
          revision,
          mode,
          "formal evidence unavailable",
          target?.currentSweep,
        );
      }
    }
    return signal.aborted ? "ignored" : "unavailable";
  }
}

function requireQA(input: Awaited<ReturnType<typeof readPlan>>) {
  const { qa, selector, ...snapshot } = input;
  ensure(qa && snapshot.complete);
  return {
    ...snapshot,
    plan: { ...snapshot.plan, ...pin(qa) },
    run: Object.freeze({ ...selector, ...pin(qa) }),
    conclusion: qa.status,
  };
}
type Snapshot = ReturnType<typeof requireQA>;
function metadata(a: Metadata, b: Metadata) {
  return a.id === b.id && a.digest === b.digest &&
    a.version === b.version && a.build === b.build;
}

async function artifacts(
  input: Snapshot,
  source: FormalInputs,
  signal: AbortSignal,
  retain: (value: { validUntil?: number } | null) => void,
) {
  const { run, plan } = input;
  const [report, index] = await Promise.all([
    readBounded(source, signal, (s) => source.results(run, s)).then((v) =>
      structuredClone(v)
    ),
    readBounded(source, signal, (s) => source.index(run, s)).then((v) =>
      structuredClone(v)
    ),
  ]);
  signal.throwIfAborted();
  retain(report);
  retain(index);
  if (!report || !index) return [];
  ensure(
    sameRun(report, run) && sameRun(index, run) &&
      Array.isArray(report.artifacts) && Array.isArray(index.entries),
  );
  const files = new Map<number, typeof index.entries[number]>();
  const membership = new Map<string, number>();
  const planned = new Set(plan.cases.map(caseKey));
  for (const entry of index.entries) {
    ensure(
      positive(entry.id) && !files.has(entry.id) && Array.isArray(entry.cases),
    );
    for (const c of entry.cases) {
      const key = caseKey(c);
      ensure(
        systems.includes(c.os) && text(c.name) && planned.has(key) &&
          !membership.has(key),
      );
      membership.set(key, entry.id);
    }
    files.set(entry.id, entry);
  }
  const seen = new Set<string>();
  const accepted = [];
  for (const a of report.artifacts) {
    const file = files.get(a.id);
    const key = caseKey(a);
    ensure(
      file && metadata(a, file) && /^sha256:[0-9a-f]{64}$/.test(a.digest) &&
        a.version === plan.version && a.build === plan.build &&
        a.sha === run.sha &&
        a.runId === run.runId && a.attempt === run.attempt && !seen.has(key) &&
        systems.includes(a.os) && text(a.name) &&
        membership.get(key) === a.id &&
        ["passed", "partial", "failed"].includes(a.status),
    );
    seen.add(key);
    accepted.push({
      sha: a.sha,
      ...pin(a),
      os: a.os,
      name: a.name,
      id: a.id,
      status: a.status,
      digest: a.digest,
      version: a.version,
      build: a.build,
    });
  }
  return accepted;
}

// Use one instance per issue. The concurrent FormalSources reads in a
// collection share only the in-flight snapshot. Confirmation after hashing,
// and a later merge check, both read fresh records.
export function formalSources(
  q: Queue,
  issue: number,
  source: FormalInputs,
  signal: AbortSignal,
  target?: FormalTarget,
): FormalSources {
  const actors = source.actors?.bind(source);
  const { window, retain } = evidenceWindow();
  function include(other: { validUntil?: number; expiresAt?: number }) {
    window.validUntil = Math.min(
      window.validUntil ?? Infinity,
      other.validUntil ?? Infinity,
    );
    window.expiresAt = Math.min(
      window.expiresAt ?? Infinity,
      other.expiresAt ?? Infinity,
    );
  }
  if (target) include(target);
  // Renewals can change expiry between reads without changing the decision.
  // Keep the earliest limit for this sweep and compare only stable evidence.
  function decisionSnapshot<
    T extends { validUntil?: number; authorityDigest?: string },
  >(value: T | null) {
    if (!value) return null;
    const copy = structuredClone(value);
    const until = copy.validUntil;
    if (until === undefined) {
      ensure(copy.authorityDigest === undefined);
      return copy;
    }
    retain(copy);
    delete copy.validUntil;
    return copy;
  }
  async function collect() {
    const input = requireQA(await readPlan(q, issue, source, signal, target));
    include(input.pullWindow ?? input.window);
    const directory = actors
      ? await actorIndex(
        issue,
        await readBounded(source, signal, (s) => actors(issue, s)),
      )
      : undefined;
    if (directory) {
      const { change } = input;
      change.implementers = change.implementers.map((handle) =>
        directory.resolve("implementer", handle)
      );
      change.actorDirectoryDigest = directory.digest;
      retain({ validUntil: directory.expires });
    } else ensure(input.change.actorDirectoryDigest === undefined);
    const entries = await artifacts(input, source, signal, retain);
    const qa: FormalFacts["qa"] = {
      repo: REPO,
      issue,
      plan: input.plan,
      mode: "enforce",
      conclusion: input.conclusion,
      artifacts: entries,
    };
    return { ...input, qa, directory };
  }
  let pending: ReturnType<typeof collect> | undefined;
  let snapshot: Awaited<ReturnType<typeof collect>> | undefined;
  function read(id: number) {
    ensure(id === issue);
    if (!pending) {
      snapshot = undefined;
      pending = collect().then((s) => snapshot = s).finally(() =>
        pending = undefined
      );
    }
    return pending;
  }
  return {
    signal,
    currentSweep: target?.currentSweep,
    get validUntil() {
      return window.validUntil ?? Infinity;
    },
    get expiresAt() {
      return window.expiresAt ?? Infinity;
    },
    change: async (id) => structuredClone((await read(id)).change),
    latestQA: async (id) => structuredClone((await read(id)).qa),
    requiredChecks: async (id) => structuredClone((await read(id)).checks),
    async verification(id) {
      const [{ d, directory }, v] = await Promise.all([
        read(id),
        readBounded(source, signal, (s) => source.verification(id, s)).then(
          decisionSnapshot,
        ),
      ]);
      if (
        !v || v.criteria.length !== d.criteria.length ||
        !d.criteria.every((c, i) => c.caseIndex === v.criteria[i].caseIndex) ||
        d.regression.caseIndex !== v.regression.caseIndex
      ) return null;
      if (directory) v.actor = directory.resolve("verification", v.actor);
      return v;
    },
    async review(id) {
      ensure(id === issue);
      const decision = readBounded(source, signal, (s) => source.review(id, s))
        .then(decisionSnapshot);
      if (!actors) return decision;
      const [{ directory }, v] = await Promise.all([read(id), decision]);
      ensure(directory);
      if (v) v.actor = directory.resolve("review", v.actor);
      return v;
    },
    async archive(id) {
      const current = snapshot;
      const entry = current?.qa.artifacts.find((a) => a.id === id);
      if (!current || !entry || signal.aborted) return null;
      const selected = () => {
        const job = eligible(q, issue);
        return job?.sha === current.run.sha &&
          job.expected === current.run.runId + "/" + current.run.attempt;
      };
      if (!selected()) return null;
      const original = await readBounded(
        source,
        signal,
        (s) => source.original(current.run, id, s),
      );
      if (
        signal.aborted || snapshot !== current || !selected() || !original ||
        !sameRun(original, current.run) || !metadata(entry, original) ||
        !(original.bytes instanceof Uint8Array) || !original.bytes.length
      ) return null;
      // assessArchives measures this private byte snapshot exactly once per ID.
      return {
        repo: REPO,
        id,
        sha: original.sha,
        ...pin(original),
        digest: original.digest,
        bytes: new Uint8Array(original.bytes),
      } satisfies Archive;
    },
  };
}
