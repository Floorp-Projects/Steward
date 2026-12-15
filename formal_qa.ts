import {
  captureWindow,
  formalExpired,
  type FormalWindow,
} from "./formal_window.ts";
export { formalExpired } from "./formal_window.ts";
import {
  type Archive,
  assessArchives,
  type Plan,
  type Report,
} from "./actions.ts";
import { type Queue, REPO } from "./queue.ts";

type Change = {
  repo: string;
  issue: number;
  pr: number;
  sha: string;
  base: string;
  diffDigest: string;
  implementers: string[];
  actorDirectoryDigest?: string;
};
type Execution = {
  repo: string;
  issue: number;
  plan: Plan;
  mode: Report["mode"];
  conclusion: "passed" | "pending" | "failed";
  artifacts: Parameters<typeof assessArchives>[2]["artifacts"];
};
type Check = Required<Report["checks"][number]> & { repo: string };
export type FormalFacts = { change: Change; qa: Execution; checks: Check[] };

type Decision = {
  id: string;
  actor: string;
  context: string;
  authorityDigest?: string;
};
type Finding = { caseIndex: number; outcome: "passed" | "failed" | "pending" };
export type Verification = Decision & {
  // One finding per baseline criterion in its original order. Each index
  // references the ordered case list in the same immutable plan.
  criteria: Finding[];
  regression: Finding;
};
export type Review = Decision & {
  verdict: "approved" | "changes_requested" | "pending";
  unresolvedMajor: number;
};

// Trusted collectors resolve the current head, workflow policy, records and
// stable actor aliases independently of PR code and the report's contents.
// Read the latest records, including a dismissal or failure, never the latest
// successful ones. No free text, account names or archive bytes in provenance.
export interface FormalSources extends FormalWindow {
  change(issue: number): Promise<Change>;
  latestQA(issue: number): Promise<Execution>;
  requiredChecks(issue: number): Promise<Check[]>;
  verification(issue: number): Promise<Verification | null>;
  review(issue: number): Promise<Review | null>;
  archive(id: number): Promise<Archive | null>;
}

function canonical(value: unknown) {
  return JSON.stringify(
    value,
    (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
        : v,
  );
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const alias = (s: string) =>
  typeof s === "string" && /^[\w.:-]{1,128}$/.test(s);
const digest = (s: string) =>
  typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);

function pinned(plan: Plan) {
  const { required, checkRuns } = plan;
  return plan.enabled === true && positive(plan.runId) &&
    positive(plan.attempt) &&
    required.length > 0 && new Set(required).size === required.length &&
    checkRuns != null &&
    Object.keys(checkRuns).length === required.length &&
    required.every((name) => {
      const pin = checkRuns[name];
      return name.trim() && pin && positive(pin.runId) && positive(pin.attempt);
    }) &&
    plan.cases.length > 0 &&
    plan.cases.every((c) =>
      ["windows", "macos", "linux"].includes(c.os) && c.name.trim()
    );
}

function current(issue: number, p: Plan, { change, qa, checks }: FormalFacts) {
  return change.repo === REPO && change.issue === issue &&
    positive(change.pr) &&
    change.sha === p.sha && typeof change.base === "string" &&
    /^[0-9a-f]{40}$/.test(change.base) &&
    change.base !== p.sha && digest(change.diffDigest) &&
    Array.isArray(change.implementers) && change.implementers.length > 0 &&
    Array.from(change.implementers).every(alias) &&
    qa.repo === REPO && qa.issue === issue && qa.mode === "enforce" &&
    ["passed", "failed", "pending"].includes(qa.conclusion) &&
    canonical(qa.plan) === canonical(p) &&
    checks.length === p.required.length &&
    p.required.every((name) => {
      const matched = checks.filter((c) => c.name === name);
      const pin = p.checkRuns![name]!;
      const c = matched[0];
      return matched.length === 1 && c.repo === REPO && c.sha === p.sha &&
        c.runId === pin.runId && c.attempt === pin.attempt &&
        ["passed", "failed", "pending"].includes(c.status);
    }) &&
    qa.artifacts.length <= p.cases.length &&
    qa.artifacts.every((a) =>
      positive(a.id) && a.sha === p.sha && a.runId === p.runId &&
      a.attempt === p.attempt && digest(a.digest) &&
      ["passed", "failed", "partial"].includes(a.status) &&
      p.cases.some((c) => c.os === a.os && c.name === a.name)
    );
}

// Reviewers and verifiers must have considered this exact report, change,
// acceptance criteria, regression target, QA artifacts and required CI attempts.
export async function formalContext(
  q: Queue,
  issue: number,
  facts: FormalFacts,
) {
  const job = q.get(issue);
  if (
    !job || !["qa", "review"].includes(job.stage) ||
    job.sha !== facts.change.sha
  ) return null;
  const baseline = q.caseRecord(job, "baseline");
  const proposal = q.caseRecord(job, "proposal");
  if (
    baseline?.reproduced !== true || !Array.isArray(baseline.criteria) ||
    !baseline.criteria.length || proposal?.sha !== job.sha ||
    !proposal?.regression
  ) return null;
  const encoded = new TextEncoder().encode(canonical({
    issue,
    attempt: job.attempt,
    baseline,
    proposal,
    facts,
  }));
  const bytes = await crypto.subtle.digest("SHA-256", encoded);
  return {
    digest: "sha256:" + new Uint8Array(bytes).toHex(),
    criteria: baseline.criteria.length,
  };
}

async function collect(s: FormalSources, issue: number) {
  const [change, qa, checks, verify, review] = await Promise.all([
    s.change(issue),
    s.latestQA(issue),
    s.requiredChecks(issue),
    s.verification(issue),
    s.review(issue),
  ]);
  return structuredClone({ facts: { change, qa, checks }, verify, review });
}

function decisions(
  { facts, verify, review }: Awaited<ReturnType<typeof collect>>,
  context: NonNullable<Awaited<ReturnType<typeof formalContext>>>,
) {
  const { change, qa } = facts;
  function independent(d: Decision) {
    return (d.authorityDigest === undefined || digest(d.authorityDigest)) &&
      alias(d.id) && alias(d.actor) && d.context === context.digest &&
      !change.implementers.includes(d.actor);
  }
  function passed(f: Finding) {
    return f?.outcome === "passed" && Number.isSafeInteger(f.caseIndex) &&
      f.caseIndex >= 0 && f.caseIndex < qa.plan.cases.length;
  }
  const provenance: Record<string, string | number | (string | number)[]> = {
    pr: change.pr,
    base: change.base,
    diff: change.diffDigest,
    implementers: change.implementers,
    context: context.digest,
    conclusion: qa.conclusion,
  };
  const verified = verify && independent(verify) &&
    Array.isArray(verify.criteria) &&
    verify.criteria.length === context.criteria &&
    Array.from(verify.criteria).every(passed) && passed(verify.regression);
  if (verified) {
    provenance.verification = verify.id;
    provenance.verifier = verify.actor;
    if (verify.authorityDigest) {
      provenance.verificationAuthority = verify.authorityDigest;
    }
    provenance.criteria = verify.criteria.map((f) => f.caseIndex);
    provenance.regression = verify.regression.caseIndex;
  }
  const reviewed = review && independent(review) && review.id !== verify?.id &&
    review.verdict === "approved" && review.unresolvedMajor === 0;
  if (reviewed) {
    provenance.review = review.id;
    provenance.reviewer = review.actor;
    if (review.authorityDigest) {
      provenance.reviewAuthority = review.authorityDigest;
    }
  }
  return { verified: !!verified, reviewed: !!reviewed, provenance };
}

// Production entry point. No aggregate, self-reported pass flags, workflow
// selection, or calculated digest is accepted from a report.
export async function assessFormalQA(
  q: Queue,
  issue: number,
  sources: FormalSources,
) {
  const result = await assessFormalState(q, issue, sources);
  return result === "changed" ? "ignored" : result;
}

// The monitor distinguishes inconsistent reads from an identical pending result.
export async function assessFormalState(
  q: Queue,
  issue: number,
  sources: FormalSources,
) {
  const revision = q.revision(issue);
  const modeRevision = q.modeRevision();
  function changed() {
    return formalExpired(sources) || q.revision(issue) !== revision ||
      q.modeRevision() !== modeRevision || q.mode() === "emergency";
  }
  const job = q.get(issue);
  if (
    job?.stage !== "qa" || !job.expected || !job.sha || changed()
  ) {
    return "ignored";
  }
  const run = job.expected, sha = job.sha;
  const p = q.plan(issue, run) as Plan | undefined;
  if (!p) return "ignored";
  function hold(reason: string) {
    if (changed()) return "ignored";
    return q.result(
      issue,
      {
        sha,
        run,
        mode: "enforce",
        ci: "pending",
        qa: "partial",
        evidenceVerified: false,
        regressionVerified: false,
        reviewClear: false,
        holdReason: reason,
      },
      p,
      revision,
      modeRevision,
      captureWindow(sources),
    );
  }
  try {
    if (!pinned(p)) return hold("formal workflow pins required");
    const snapshot = await collect(sources, issue);
    if (!current(issue, p, snapshot.facts)) {
      return hold("formal sources disagree");
    }
    const context = await formalContext(q, issue, snapshot.facts);
    if (!context) return hold("case records incomplete");
    const { verified, reviewed, provenance } = decisions(snapshot, context);
    const { qa, checks } = snapshot.facts;
    const archives = new Map<number, Archive>();
    for (const id of new Set(qa.artifacts.map((a) => a.id))) {
      if (changed()) return "ignored";
      const archive = await sources.archive(id);
      if (archive) archives.set(id, archive);
    }
    let inconsistent = false;
    const outcome = await assessArchives(
      q,
      issue,
      {
        repo: REPO,
        sha,
        runId: p.runId,
        attempt: p.attempt,
        mode: "enforce",
        checks,
        artifacts: qa.artifacts,
        resolved: verified,
        regression: verified,
        independent: reviewed,
        clear: reviewed && qa.conclusion === "passed",
      },
      archives,
      async () => {
        if (changed()) return null;
        const latest = await collect(sources, issue);
        inconsistent = canonical(latest) !== canonical(snapshot);
        return !inconsistent && !changed()
          ? {
            revision,
            modeRevision,
            provenance,
            window: captureWindow(sources),
          }
          : null;
      },
    );
    return inconsistent ? "changed" : outcome;
  } catch {
    return hold("formal evidence unavailable");
  }
}

// Re-check the exact decisions and input set before closing a merged change.
// The measured archive digests are already persisted with this review.
export async function sameFormalReview(
  q: Queue,
  issue: number,
  sources: FormalSources,
) {
  return await formalReviewState(q, issue, sources) === "same";
}

export async function formalReviewState(
  q: Queue,
  issue: number,
  sources: FormalSources,
) {
  const revision = q.revision(issue), mode = q.modeRevision();
  const changed = () =>
    sources.signal?.aborted || q.mode() === "emergency" ||
    q.modeRevision() !== mode || q.revision(issue) !== revision ||
    q.github.restricted(issue) || q.get(issue)?.stage !== "review";
  try {
    const proof = q.reviewProof(issue);
    if (!proof || changed()) return "stale";
    if (formalExpired(sources)) return "unavailable";
    if (proof.originsChanged) return "changed";
    const p = q.plan(issue, proof.run) as Plan | undefined;
    if (!p || !pinned(p)) return "unavailable";
    const latest = await collect(sources, issue);
    if (changed()) return "stale";
    if (!current(issue, p, latest.facts)) return "unavailable";
    const context = await formalContext(q, issue, latest.facts);
    if (changed()) return "stale";
    if (!context) return "unavailable";
    const confirmed = q.reviewProof(issue);
    if (!confirmed) return "stale";
    if (
      confirmed.originsChanged ||
      confirmed.originDigest !== proof.originDigest ||
      q.workflowAdvanced(issue, proof.run, proof.sha, proof.pr)
    ) {
      return "changed";
    }
    const decision = decisions(latest, context);
    if (formalExpired(sources)) return "unavailable";
    return decision.reviewed && decision.verified &&
        canonical(decision.provenance) === canonical(proof.provenance)
      ? "same"
      : "changed";
  } catch {
    return changed() ? "stale" : "unavailable";
  }
}
