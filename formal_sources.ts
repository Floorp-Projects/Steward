import {
  type Archive,
  type Plan,
  rescheduleCheck,
  schedule,
} from "./actions.ts";
import type { FormalFacts, FormalSources } from "./formal_qa.ts";
import { type Queue, REPO } from "./queue.ts";

type Case = Plan["cases"][number];
type Change = FormalFacts["change"];
type Subject = Pick<Change, "repo" | "issue" | "pr" | "sha">;
type Origin = { authority: string; workflow: string };
type Pin = Pick<Plan, "runId" | "attempt">;
type Artifact = FormalFacts["qa"]["artifacts"][number];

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
  cases: (Case & { source: string })[];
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
export interface SchedulingInputs {
  change: FormalSources["change"];
  definition(issue: number, signal: AbortSignal): Promise<Definition | null>;
  // The authority supplies the complete lineage for this selector, including
  // pending and unsuccessful attempts. An incomplete page cannot establish latest.
  runs(
    selector: Readonly<Selector>,
    signal: AbortSignal,
  ): Promise<{ complete: boolean; executions: Execution[] }>;
}
export interface FormalInputs extends SchedulingInputs {
  verification: FormalSources["verification"];
  review: FormalSources["review"];
  results(
    run: Readonly<ExecutionRef>,
    signal: AbortSignal,
  ): Promise<(ExecutionRef & { artifacts: Artifact[] }) | null>;
  // The result payload may not select an arbitrary file for download.
  // Resolve IDs, membership and expected digests through an independent index.
  index(
    run: Readonly<ExecutionRef>,
    signal: AbortSignal,
  ): Promise<
    (ExecutionRef & { entries: (Metadata & { cases: Case[] })[] }) | null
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
function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
function text(value: string) {
  return typeof value === "string" && !!value.trim();
}
const systems = ["windows", "macos", "linux"] as const;
const sameSubject = (a: Subject, b: Subject) =>
  a.repo === b.repo && a.issue === b.issue && a.pr === b.pr && a.sha === b.sha;
const sameSelector = (a: Selector, b: Selector) =>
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
function policy(q: Queue, issue: number, change: Change, d: Definition | null) {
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
  const commitment = JSON.stringify([
    d.base,
    d.diffDigest,
    qa,
    checks,
    d.version,
    d.build,
    cases,
    excluded,
    d.cases.map((c) => c.source),
    d.criteria.map((c) => [c.criterion, c.caseIndex]),
    d.regression.reference,
    d.regression.caseIndex,
  ]);
  return { d, qa, checks, cases, excluded, commitment };
}

async function latest(
  source: SchedulingInputs,
  selector: Selector,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const history = structuredClone(await source.runs(selector, signal));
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

async function readPlan(
  q: Queue,
  issue: number,
  source: SchedulingInputs,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  ensure(eligible(q, issue));
  const [change, definition] = await Promise.all([
    source.change(issue),
    source.definition(issue, signal),
  ]).then((v) => structuredClone(v));
  const input = policy(q, issue, change, definition);
  const { d, cases, excluded } = input;
  const [qa, required] = await Promise.all([
    latest(source, input.qa, signal),
    Promise.all(
      input.checks.map((s) => latest(source, s, signal).catch(() => null)),
    ),
  ]);
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input.commitment),
  );
  signal.throwIfAborted();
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
    ...pin(qa),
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
    run: Object.freeze({ ...input.qa, ...pin(qa) }),
    conclusion: qa.status,
    d,
  };
}

// Trusted scheduling only. Reading results never changes a workflow pin.
export async function syncFormalPlan(
  q: Queue,
  issue: number,
  source: SchedulingInputs,
  signal: AbortSignal,
) {
  const revision = q.revision(issue), mode = q.modeRevision();
  try {
    const { plan, complete } = await readPlan(q, issue, source, signal);
    if (
      signal.aborted || q.modeRevision() !== mode ||
      q.revision(issue) !== revision
    ) return "ignored";
    const run = plan.runId + "/" + plan.attempt;
    const expected = q.get(issue)?.expected;
    const prior = expected
      ? q.plan(issue, expected) as typeof plan | undefined
      : undefined;
    if (expected !== run) {
      if (!complete) {
        // A confirmed newer QA run invalidates a previous review even when CI
        // is unavailable. Queue.expect stores a wait only when it already has
        // a pinned schedule. Never create an incomplete first plan.
        if (
          prior?.sha === plan.sha && order(plan, prior) > 0 &&
          prior.required.some((name) => {
            const p = prior.checkRuns?.[name];
            return p && positive(p.runId) && positive(p.attempt);
          })
        ) schedule(q, issue, plan);
        return "unavailable";
      }
      return schedule(q, issue, plan) ? "scheduled" : "ignored";
    }
    ensure(prior && prior.definitionDigest === plan.definitionDigest);
    const changes = plan.required.filter((name) => {
      if (!Object.hasOwn(plan.checkRuns, name)) return false;
      const cmp = order(plan.checkRuns[name], prior.checkRuns[name]);
      ensure(cmp >= 0);
      return cmp > 0;
    });
    for (const name of changes) {
      if (!rescheduleCheck(q, issue, plan, name, plan.checkRuns[name])) {
        return "ignored";
      }
    }
    if (!complete) return "unavailable";
    return changes.length ? "scheduled" : "current";
  } catch {
    return signal.aborted ? "ignored" : "unavailable";
  }
}

type Snapshot = Awaited<ReturnType<typeof readPlan>>;
function metadata(a: Metadata, b: Metadata) {
  return a.id === b.id && a.digest === b.digest &&
    a.version === b.version && a.build === b.build;
}

async function artifacts(
  input: Snapshot,
  source: FormalInputs,
  signal: AbortSignal,
) {
  const { run, plan } = input;
  const [report, index] = await Promise.all([
    source.results(run, signal),
    source.index(run, signal),
  ]).then((v) => structuredClone(v));
  signal.throwIfAborted();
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
): FormalSources {
  async function collect() {
    const input = await readPlan(q, issue, source, signal);
    ensure(input.complete);
    const entries = await artifacts(input, source, signal);
    const qa: FormalFacts["qa"] = {
      repo: REPO,
      issue,
      plan: input.plan,
      mode: "enforce",
      conclusion: input.conclusion,
      artifacts: entries,
    };
    return { ...input, qa };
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
    change: async (id) => structuredClone((await read(id)).change),
    latestQA: async (id) => structuredClone((await read(id)).qa),
    requiredChecks: async (id) => structuredClone((await read(id)).checks),
    async verification(id) {
      const [{ d }, v] = await Promise.all([read(id), source.verification(id)]);
      if (
        !v || v.criteria.length !== d.criteria.length ||
        !d.criteria.every((c, i) => c.caseIndex === v.criteria[i].caseIndex) ||
        d.regression.caseIndex !== v.regression.caseIndex
      ) return null;
      return structuredClone(v);
    },
    review(id) {
      ensure(id === issue);
      signal.throwIfAborted();
      return source.review(id);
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
      const original = await source.original(current.run, id, signal);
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
