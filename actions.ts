import { type Queue, REPO, type Result } from "./queue.ts";
type OS = "windows" | "macos" | "linux";
type Case = { os: OS; name: string };
type Identity = { sha: string; runId: number; attempt: number };
export type Plan = Identity & {
  enabled: boolean;
  version: string;
  build: string;
  required: string[];
  cases: Case[];
  excluded: Partial<Record<OS, string>>;
};
export type Report = Identity & {
  repo: string;
  mode: Result["mode"];
  checks: { name: string; status: Result["ci"]; sha: string }[];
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
  a.sha === b.sha && token(a) === token(b);
// Plan comes from trusted scheduling and branch policy, never from the report.
export function schedule(q: Queue, issue: number, p: Plan) {
  if (!positive(p.runId) || !positive(p.attempt)) return false;
  return q.expect(issue, p.sha, token(p), p);
}
export function assess(q: Queue, issue: number, r: Report) {
  const p = q.plan(issue, token(r)) as Plan | undefined;
  if (!p || r.repo !== REPO || !same(p, r)) return "ignored";
  const checks = r.checks.filter((c) =>
    c.sha === p.sha && p.required.includes(c.name)
  );
  const ci = checks.some((c) => c.status === "failed")
    ? "failed"
    : p.required.length && p.required.every((n) =>
        n.trim() && checks.filter((c) => c.name === n).length === 1 &&
        checks.some((c) => c.name === n && c.status === "passed")
      )
    ? "passed"
    : "pending";
  const valid = r.artifacts.filter((a) =>
    same(p, a) && positive(a.id) && /^sha256:[0-9a-f]{64}$/.test(a.digest) &&
    a.actualDigest === a.digest && a.version === p.version &&
    a.build === p.build
  );
  const matches = (c: Case) =>
    valid.filter((a) => a.os === c.os && a.name === c.name);
  const complete =
    !!(p.enabled && p.version.trim() && p.build.trim() && p.cases.length &&
      (["windows", "macos", "linux"] as const).every((os) =>
        p.cases.some((c) => c.os === os) || p.excluded[os]?.trim()
      ) &&
      p.cases.every((c) => c.name.trim() && matches(c).length === 1));
  const failed = p.cases.some((c) =>
    matches(c).some((a) => a.status === "failed")
  );
  const qa = failed
    ? "failed"
    : complete && p.cases.every((c) => matches(c)[0].status === "passed")
    ? "passed"
    : "partial";
  return q.result(issue, {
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
      : !complete
      ? "missing evidence"
      : "CI, QA or independent review incomplete",
    evidence: { plan: p, artifacts: valid, checks },
  });
}
