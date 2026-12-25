import { captureWindow, type FormalWindow } from "./formal_window.ts";
import {
  bindPullWindow,
  type FormalInputs,
  formalSources,
  type FormalTarget,
  readPullState,
  syncFormalPlan,
} from "./formal_sources.ts";
import {
  assessFormalState,
  formalExpired,
  formalReviewState,
} from "./formal_qa.ts";
import { inspectHumanMerge, type MergePolicy } from "./github_merge.ts";
import type { Queue } from "./queue.ts";
import type { Locale } from "./public_reply.ts";

type Options = {
  inputs: FormalInputs;
  merge?: {
    request: typeof fetch;
    policy: MergePolicy;
    locale: (issue: number) => Locale | null;
  };
  limit: number;
  after?: number;
  timeoutMs: number;
};
type Outcome =
  | "blocked"
  | "requeued"
  | "invalidated"
  | "pending"
  | "review"
  | "unchanged"
  | "stale"
  | "unavailable"
  | "merged";

// One case per deadline. A previously accepted decision must stay valid
// throughout a sweep. Never re-promote it in the same pass as a withdrawal.
async function inspect(
  q: Queue,
  issue: number,
  target: FormalTarget,
  options: Options,
  signal: AbortSignal,
): Promise<Outcome> {
  const expiresAt = performance.now() + options.timeoutMs;
  target = { ...target, expiresAt };
  const original = q.get(issue)!;
  const revision = q.revision(issue);
  const active = () =>
    q.mode() === "running" && q.modeRevision() === target.modeRevision &&
    !q.github.restricted(issue);
  const wait = original.stage === "qa"
    ? q.formalWaits.begin(issue, target.modeRevision, revision)
    : undefined;
  const mergeWait = original.stage === "review"
    ? q.formalWaits.begin(issue, target.modeRevision, revision, "review")
    : undefined;
  const sweep = wait ?? mergeWait;
  if (!sweep?.current()) return "stale";
  const currentSweep = sweep.current;
  target = { ...target, currentSweep };
  let phase: "pull" | "schedule" | "evidence" = "pull";
  let phaseRevision = revision;
  function revoke(changed = false): Outcome {
    if (!active() || signal.aborted || !currentSweep()) return "stale";
    if (original.stage !== "review" || !original.expected) {
      wait?.(performance.now() >= expiresAt ? "timeout" : phase, phaseRevision);
      return "unavailable";
    }
    if (q.get(issue)?.stage === "qa") return "invalidated";
    return q.invalidateFormalReview(
        issue,
        original.expected,
        revision,
        target.modeRevision,
        changed ? "formal approval changed" : "formal evidence unavailable",
        currentSweep,
      )
      ? "invalidated"
      : "stale";
  }
  const timer = new AbortController();
  const combined = AbortSignal.any([signal, timer.signal]);
  const timeout = setTimeout(() => timer.abort(), options.timeoutMs);
  const cancelled = Promise.withResolvers<false>();
  const abort = () => cancelled.resolve(false);
  combined.addEventListener("abort", abort, { once: true });
  try {
    // A signed notification is only a wake-up. Recheck the same current
    // finding before withdrawing work, even when formal QA is unavailable.
    const finding = await readPullState(
      issue,
      target,
      options.inputs,
      combined,
    );
    target = bindPullWindow(target, finding);
    if (finding.status === "merged") {
      target = { ...target, merged: true };
      q.suppressMergedNotice(
        issue,
        target.pr,
        target.sha,
        revision,
        target.modeRevision,
        target.currentSweep,
      );
    } else if (finding.status !== "clear") {
      const again = await readPullState(
        issue,
        target,
        options.inputs,
        combined,
      );
      if (signal.aborted || !active() || q.revision(issue) !== revision) {
        return "stale";
      }
      if (
        combined.aborted || performance.now() >= expiresAt ||
        again.status !== finding.status ||
        again.eventId !== finding.eventId
      ) return revoke();
      target = bindPullWindow(target, again);
      const applied = q.reviewChange(
        issue,
        target.attempt,
        target.sha,
        finding.status,
        finding.eventId,
        {
          revision,
          modeRevision: target.modeRevision,
          pr: target.pr,
          window: {
            currentSweep,
            signal: combined,
            expiresAt: target.expiresAt,
            validUntil: target.validUntil,
          },
        },
      );
      return applied ? "requeued" : revoke(true);
    }
    if (!active() || revision !== q.revision(issue)) return "stale";
    phase = "schedule";
    const status = await syncFormalPlan(
      q,
      issue,
      options.inputs,
      combined,
      target,
      (window) => target = window,
    );
    if (!active() || signal.aborted) return "stale";
    if (original.stage === "review" && q.get(issue)?.stage === "qa") {
      return "invalidated";
    }
    if (
      status === "unavailable" || combined.aborted || formalExpired(target) ||
      performance.now() >= expiresAt
    ) return revoke();
    if (status === "ignored") return "stale";
    if (!sweep.current()) return "stale";
    const source = formalSources(q, issue, options.inputs, combined, target);
    if (original.stage === "qa") {
      phase = "evidence";
      const assessmentRevision = q.revision(issue);
      phaseRevision = assessmentRevision;
      const result = await assessFormalState(q, issue, source);
      if (signal.aborted || !active() || !sweep.current()) return "stale";
      if (
        (result === "ignored" || result === "changed") &&
        formalExpired(source)
      ) {
        wait?.("timeout", assessmentRevision);
        return "unavailable";
      }
      if (result === "review" && target.merged) {
        q.suppressMergedNotice(
          issue,
          target.pr,
          target.sha,
          q.revision(issue),
          target.modeRevision,
          target.currentSweep,
        );
      }
      if (result === "review" || result === "blocked") return result;
      if (result === "queued") return "requeued";
      if (
        (result === "ignored" || result === "changed") &&
        q.revision(issue) !== assessmentRevision
      ) {
        return "stale";
      }
      wait?.(
        result === "changed" ? "changed" : null,
        assessmentRevision,
      );
      // An identical non-passing result is deduplicated in history, but the
      // operator still needs to see that formal evidence remains outstanding.
      return "pending";
    }
    const state = await formalReviewState(q, issue, source);
    if (!sweep.current()) return "stale";
    if (combined.aborted || performance.now() >= expiresAt) return revoke();
    if (state === "stale" || revision !== q.revision(issue)) return "stale";
    if (state !== "same") return revoke(state === "changed");
    if (!target.merged) {
      mergeWait?.(null);
      return "unchanged";
    }
    const merge = options.merge;
    if (!merge) {
      mergeWait?.("mergeSetup");
      return "pending";
    }
    let locale: Locale | null;
    try {
      locale = merge.locale(issue);
    } catch {
      locale = null;
    }
    if (signal.aborted || !active() || revision !== q.revision(issue)) {
      return "stale";
    }
    if (formalExpired(source)) return revoke();
    if (!locale) {
      mergeWait?.("mergeLocale");
      return "pending";
    }
    const merged = await Promise.race([
      cancelled.promise,
      inspectHumanMerge(
        q,
        issue,
        locale,
        merge.policy,
        source,
        combined,
        merge.request,
      ),
    ]);
    if (merged === "merged") return "merged";
    if (!sweep.current()) return "stale";
    if (signal.aborted || !active() || revision !== q.revision(issue)) {
      return "stale";
    }
    if (merged === "changed") return revoke(true);
    if (merged === "unavailable" || formalExpired(source)) return revoke();
    if (merged === "stale") return "stale";
    mergeWait?.("mergeProof");
    return "pending";
  } catch {
    return revoke();
  } finally {
    clearTimeout(timeout);
    combined.removeEventListener("abort", abort);
    timer.abort();
  }
}

export async function reviewFormalPage(
  q: Queue,
  options: Options,
  signal: AbortSignal,
) {
  const { limit, after = 0, timeoutMs } = options;
  if (
    !Number.isInteger(limit) || limit < 1 || limit > 100 ||
    !Number.isSafeInteger(after) || after < 0 ||
    !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
  ) throw Error("Invalid QA sweep parameters");
  const modeRevision = q.modeRevision();
  const stopped = () =>
    signal.aborted || q.mode() !== "running" ||
    q.modeRevision() !== modeRevision;
  const counts = {
    blocked: 0,
    requeued: 0,
    invalidated: 0,
    pending: 0,
    review: 0,
    unchanged: 0,
    stale: 0,
    unavailable: 0,
    merged: 0,
  };
  let cursor = after;
  const page = q.formalCandidates(after, limit);
  for (const row of page) {
    if (stopped()) break;
    const issue = Number(row.issue);
    cursor = issue;
    if (q.suspendExpiredChoice(issue, modeRevision)) {
      counts.invalidated++;
      continue;
    }
    const { job, pr, revision } = q.readView(() => ({
      job: q.get(issue),
      pr: q.dashboardPublications(issue)[0]?.publication,
      revision: q.revision(issue),
    }));
    if (
      !job?.sha || job.attempt !== row.attempt || job.sha !== row.sha ||
      !["qa", "review"].includes(job.stage) || q.github.restricted(issue)
    ) {
      counts.stale++;
      continue;
    }
    if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1) {
      if (
        job.stage === "review" && job.expected && q.invalidateFormalReview(
          issue,
          job.expected,
          revision,
          modeRevision,
          "formal evidence unavailable",
        )
      ) counts.invalidated++;
      else {
        if (job.stage === "qa" && !stopped()) {
          q.formalWaits.begin(issue, modeRevision, revision)("publication");
        }
        counts.unavailable++;
      }
      continue;
    }
    const result = await inspect(
      q,
      issue,
      { pr, sha: job.sha, attempt: job.attempt, modeRevision },
      options,
      signal,
    );
    counts[result]++;
  }
  return {
    ...counts,
    next: stopped() || page.length === limit ? cursor : null,
    stopped: stopped(),
  };
}

// Dispatch may race a sweep or run while periodic checks are paused.
// Require the published PR and the exact review that queued this notice.
export function reviewNoticeTarget(q: Queue, issue: number, payload: string) {
  const { job, detail } = JSON.parse(payload);
  const current = q.get(issue), proof = q.reviewProof(issue);
  if (
    !proof || proof.originsChanged || !current || q.mode() !== "running" ||
    q.github.restricted(issue) ||
    current.attempt !== job.attempt || job.issue !== issue ||
    job.stage !== "review" ||
    proof.run !== job.expected || proof.sha !== job.sha ||
    q.dashboardPublications(issue)[0]?.publication !== proof.pr
  ) return;
  const result = JSON.parse(detail);
  if (
    result.run !== proof.run || result.sha !== proof.sha ||
    result.originDigest !== proof.originDigest ||
    JSON.stringify(result.evidence?.provenance) !==
      JSON.stringify(proof.provenance)
  ) return;
  return {
    pr: proof.pr,
    sha: proof.sha,
    attempt: current.attempt,
    modeRevision: q.modeRevision(),
  };
}

export function withdrawChangedOrigins(q: Queue, issue: number, mode: number) {
  const revision = q.revision(issue);
  const proof = q.reviewProof(issue);
  if (!proof?.originsChanged) return false;
  q.invalidateFormalReview(
    issue,
    proof.run,
    revision,
    mode,
    "formal evidence unavailable",
  );
  return true;
}

export async function confirmReviewNotice(
  q: Queue,
  issue: number,
  payload: string,
  inputs: FormalInputs,
  signal: AbortSignal,
  retain?: (window: FormalWindow) => void,
) {
  if (signal.aborted) return false;
  if (withdrawChangedOrigins(q, issue, q.modeRevision())) return false;
  let target: FormalTarget | undefined = reviewNoticeTarget(q, issue, payload);
  if (!target) return false;
  const sameSweep = q.formalWaits.watch(issue), mode = target.modeRevision;
  target = { ...target, currentSweep: sameSweep };
  const revision = q.revision(issue), run = q.get(issue)?.expected;
  if (!run) return false;
  try {
    const finding = await readPullState(issue, target, inputs, signal);
    target = bindPullWindow(target, finding);
    if (
      signal.aborted || revision !== q.revision(issue) ||
      target.modeRevision !== q.modeRevision()
    ) return false;
    if (finding.status === "merged") {
      q.suppressMergedNotice(
        issue,
        target.pr,
        target.sha,
        revision,
        target.modeRevision,
        target.currentSweep,
      );
      return false;
    }
    if (finding.status !== "clear") {
      q.invalidateFormalReview(
        issue,
        run,
        revision,
        target.modeRevision,
        "formal approval changed",
        sameSweep,
      );
      return false;
    }
  } catch {
    if (!signal.aborted) {
      q.invalidateFormalReview(
        issue,
        run,
        revision,
        target.modeRevision,
        "formal evidence unavailable",
        sameSweep,
      );
    }
    return false;
  }
  const sources = formalSources(q, issue, inputs, signal, target);
  const state = await formalReviewState(q, issue, sources);
  if (
    signal.aborted || !sameSweep() || state === "stale" ||
    q.modeRevision() !== target.modeRevision || revision !== q.revision(issue)
  ) return false;
  if (
    state === "same" && reviewNoticeTarget(q, issue, payload) &&
    !formalExpired(sources)
  ) {
    // Once a pre-commit read fails the same delivery attempt cannot regain
    // authorization, even if the queue is immediately readable again.
    let valid = true;
    retain?.({
      ...captureWindow(sources),
      currentSweep: () => {
        try {
          valid = valid && !!reviewNoticeTarget(q, issue, payload) &&
            revision === q.revision(issue) &&
            mode === q.modeRevision() && sameSweep();
        } catch {
          valid = false;
        }
        return valid;
      },
    });
    return true;
  }
  q.invalidateFormalReview(
    issue,
    run,
    revision,
    target.modeRevision,
    state === "changed"
      ? "formal approval changed"
      : "formal evidence unavailable",
    sameSweep,
  );
  return false;
}
