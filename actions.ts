import { type Queue, REPO, type Result, type ScheduleGuard } from "./queue.ts";
type OS = "windows" | "macos" | "linux";
type Case = { os: OS; name: string };
type Run = { runId: number; attempt: number };
type Identity = Run & { sha: string };
export type Plan = Identity & {
  enabled: boolean;
  // Formal inputs pin the approved policy even while CI is still incomplete.
  definitionDigest?: string;
  version: string;
  build: string;
  required: string[];
  // Required workflows may run separately from QA. Pin all of them when supplied.
  checkRuns?: Partial<Record<string, Run>>;
  cases: Case[];
  excluded: Partial<Record<OS, string>>;
};
export type Report = Identity & {
  repo: string;
  mode: Result["mode"];
  checks:
    (Partial<Run> & { name: string; status: Result["ci"]; sha: string })[];
  artifacts: (Identity & Case & {
    id: number;
    digest: string;
    actualDigest: string;
    version: string;
    build: string;
    status: Result["qa"];
  })[];
  regression: boolean;
  resolved: boolean;
  independent: boolean;
  clear: boolean;
};
const token = (x: Identity) => x.runId + "/" + x.attempt;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const same = (a: Identity, b: Identity) =>
  a.sha === b.sha && a.runId === b.runId && a.attempt === b.attempt;
const caseKey = (c: Case) => c.os + "/" + c.name;

// Count all observations for this attempt before filtering malformed evidence.
// One archive may cover multiple cases, but its digest must be consistent.
export function verifiedArtifacts(p: Plan, r: Pick<Report, "artifacts">) {
  type Artifact = Report["artifacts"][number];
  const cases = new Map<string, Artifact | null>();
  const digests = new Map<number, string | null>();
  for (const a of r.artifacts) {
    if (!same(p, a)) continue;
    const key = caseKey(a);
    cases.set(key, cases.has(key) ? null : a);
    const consistent = a.digest === a.actualDigest &&
      (!digests.has(a.id) || digests.get(a.id) === a.digest);
    digests.set(a.id, consistent ? a.digest : null);
  }
  const valid = new Map<string, Artifact>();
  for (const c of p.cases) {
    const key = caseKey(c);
    const a = cases.get(key);
    if (
      a && positive(a.id) && /^sha256:[0-9a-f]{64}$/.test(a.digest) &&
      digests.get(a.id) === a.digest && a.version === p.version &&
      a.build === p.build
    ) valid.set(key, a);
  }
  return [...valid.values()];
}

// Plan comes from trusted scheduling and branch policy, never from the report.
export function schedule(
  q: Queue,
  issue: number,
  p: Plan,
  guard?: ScheduleGuard,
) {
  if (!positive(p.runId) || !positive(p.attempt)) return false;
  return q.expect(issue, p.sha, token(p), p, guard);
}

// Called on trusted CI scheduling events only; a result cannot move its own pin.
export function rescheduleCheck(
  q: Queue,
  issue: number,
  run: Identity,
  name: string,
  next: Run,
) {
  const p = q.plan(issue, token(run)) as Plan | undefined;
  const prior = p?.checkRuns?.[name];
  if (
    !p || !same(p, run) || !name.trim() || !p.required.includes(name) ||
    !prior ||
    !positive(prior.runId) || !positive(prior.attempt) ||
    !positive(next.runId) || !positive(next.attempt) ||
    next.runId < prior.runId ||
    (next.runId === prior.runId && next.attempt <= prior.attempt)
  ) return false;
  return q.advanceCheck(issue, token(run), run.sha, name, prior, next);
}

// Bytes and metadata supplied independently by the trusted archive collector.
export type Archive = Identity & {
  repo: string;
  id: number;
  digest: string;
  bytes: Uint8Array<ArrayBuffer>;
};
type Unmeasured = Omit<Report, "artifacts"> & {
  artifacts: Omit<Report["artifacts"][number], "actualDigest">[];
};
type Binding = {
  window?: import("./formal_window.ts").FormalWindow;
  revision: number;
  modeRevision: number;
  provenance: Record<string, string | number | readonly (number | string)[]>;
};

export async function assessArchives(
  q: Queue,
  issue: number,
  input: Unmeasured,
  archives: ReadonlyMap<number, Archive>,
  confirm?: () => Promise<Binding | null>,
) {
  const job = q.get(issue);
  if (
    job?.stage !== "qa" || input.repo !== REPO ||
    job.sha !== input.sha || job.expected !== token(input)
  ) return "ignored";

  // Snapshot before awaiting crypto. Never persist archive bytes or accept a reported measurement.
  const r: Report = {
    ...input,
    checks: input.checks.map((c) => ({
      name: c.name,
      sha: c.sha,
      status: c.status,
      runId: c.runId,
      attempt: c.attempt,
    })),
    artifacts: input.artifacts.map((a) => ({
      id: a.id,
      sha: a.sha,
      runId: a.runId,
      attempt: a.attempt,
      os: a.os,
      name: a.name,
      version: a.version,
      build: a.build,
      status: a.status,
      digest: a.digest,
      actualDigest: "",
    })),
  };
  const hashes = new Map<number, Promise<string>>();
  async function measure(id: number) {
    const file = archives.get(id);
    if (
      !file || file.repo !== REPO || file.id !== id || !same(r, file) ||
      !file.bytes?.length
    ) return "";
    const { digest, bytes } = file;
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const actual = "sha256:" + new Uint8Array(hash).toHex();
    return actual === digest ? actual : "";
  }
  await Promise.all(r.artifacts.map(async (a) => {
    if (!positive(a.id) || !same(r, a)) return;
    if (!hashes.has(a.id)) hashes.set(a.id, measure(a.id));
    a.actualDigest = await hashes.get(a.id)!;
  }));
  // Re-read independent sources after hashing. Queue.result also compares the
  // local issue revision, head and run inside the write transaction.
  const binding = confirm && await confirm();
  if (binding === null) return "ignored";
  return assess(q, issue, r, binding);
}

// Internal API for reports whose actualDigest values have already been measured.
export function assess(q: Queue, issue: number, r: Report, binding?: Binding) {
  const p = q.plan(issue, token(r)) as Plan | undefined;
  if (!p || r.repo !== REPO || !same(p, r)) return "ignored";
  const current = r.checks.filter((c) =>
    c.sha === p.sha && p.required.includes(c.name)
  );
  // Only accept a legacy aggregate when neither side supplies CI run IDs.
  const legacy = p.checkRuns === undefined &&
    current.every((c) => c.runId === undefined && c.attempt === undefined);
  const checks = legacy ? current : current.filter((c) => {
    const expected = p.checkRuns?.[c.name];
    return expected && positive(expected.runId) && positive(expected.attempt) &&
      c.runId === expected.runId && c.attempt === expected.attempt;
  });
  const ci = checks.some((c) => c.status === "failed")
    ? "failed"
    : p.required.length && p.required.every((n) =>
        n.trim() && checks.filter((c) => c.name === n).length === 1 &&
        checks.some((c) => c.name === n && c.status === "passed")
      )
    ? "passed"
    : "pending";
  const valid = verifiedArtifacts(p, r);
  const complete =
    !!(p.enabled && p.version.trim() && p.build.trim() && p.cases.length &&
      (["windows", "macos", "linux"] as const).every((os) =>
        p.cases.some((c) => c.os === os)
          ? p.excluded[os] === undefined
          : p.excluded[os]?.trim()
      ) &&
      p.cases.every((c) => c.name.trim()) && valid.length === p.cases.length);
  const failed = valid.some((a) => a.status === "failed");
  const qa = failed
    ? "failed"
    : complete && valid.every((a) => a.status === "passed")
    ? "passed"
    : "partial";
  return q.result(
    issue,
    {
      sha: p.sha,
      run: token(p),
      mode: r.mode,
      ci,
      qa,
      evidenceVerified: p.enabled && (failed || complete),
      regressionVerified: r.regression === true && r.resolved === true,
      reviewClear: r.clear === true && r.independent === true,
      holdReason: !p.enabled
        ? "formal QA unavailable"
        : ci === "pending"
        ? "required CI pending"
        : !complete
        ? "missing evidence"
        : qa === "partial" || binding?.provenance.conclusion === "pending"
        ? "formal QA pending"
        : binding?.provenance.conclusion === "failed" && !failed
        ? "formal sources disagree"
        : r.regression !== true || r.resolved !== true
        ? "verification pending"
        : r.independent !== true || r.clear !== true
        ? "review pending"
        : "CI, QA or independent review incomplete",
      evidence: {
        plan: p,
        artifacts: valid,
        checks,
        provenance: binding?.provenance,
      },
    },
    p,
    binding?.revision,
    binding?.modeRevision,
    binding?.window,
  );
}
