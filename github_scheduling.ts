import { beforeDeadline } from "./service_deadline.ts";
import {
  IncompleteReport,
  IssueReadError,
  readIssue,
  readOpeningReport,
  readOpenIssues,
  readReviewedIssue,
} from "./github_reader.ts";
import type { Queue } from "./queue.ts";
import {
  type AutomaticReader,
  compareAutomatic,
  matchesReport,
  type OpeningReader,
  verifyOpening,
} from "./github_content.ts";
import { StartUnconfirmed, type Worker } from "./worker.ts";

type Input = { request: typeof fetch; signal: AbortSignal };

export async function reviewActiveIssue(
  q: Queue,
  { request, signal, automatic }: Input & { automatic?: AutomaticReader },
) {
  if (signal.aborted) return "waiting";
  const target = q.github.activeTarget();
  if (!target) return q.github.activeReviewPending() ? "unconfirmed" : "idle";
  let observation;
  try {
    observation = await readOpeningReport(target.issue, signal, request);
  } catch (error) {
    if (signal.aborted) return "waiting";
    if (
      !(error instanceof IssueReadError) || error.code !== "http" ||
      (error.status !== 404 && error.status !== 410)
    ) return "unavailable";
    observation = null;
  }
  if (signal.aborted) return "waiting";
  let result = q.github.checkActive(target, observation);
  if (automatic && observation && result === "processed") {
    const proof = q.openingProof(target.issue);
    if (proof?.source === "automatic") {
      const current = await beforeDeadline(
        performance.now() + 10000,
        (s) => automatic(target.issue, s),
        signal,
      ).catch(() => null);
      if (signal.aborted) return "waiting";
      // Recheck the original attempt and operating mode in the transaction,
      // including after a slow or failed authority read.
      const status = compareAutomatic(
        proof,
        current,
        observation.state.updatedAt,
      );
      if (
        status === "security" && current &&
        q.github.quarantineAutomatic(proof.id, current, target)
      ) return "unconfirmed";
      result = q.github.checkActive(
        target,
        status === "same" ? observation : null,
      );
    }
  }
  return result === "processed" && q.github.activeReviewPending()
    ? "unconfirmed"
    : result;
}

function quotaReady(available: () => boolean) {
  try {
    return available() === true;
  } catch {
    return false;
  }
}

// One bounded page per call. Retry the same page on failure, then supply
// nextPage until null. A subsequent sweep starts again at page one.
export async function importBacklogPage(
  q: Queue,
  page: number,
  { signal, request }: Input,
) {
  const mode = q.modeRevision();
  if (signal.aborted || q.mode() !== "running") {
    throw new IssueReadError("aborted");
  }
  const { items, nextPage } = await readOpenIssues(page, signal, request);
  if (signal.aborted) throw new IssueReadError("aborted");
  const result = q.github.stageBacklogPage(items, mode);
  if (result === null) throw new IssueReadError("aborted");
  return { ...result, nextPage };
}

// A provisional retry delay for missing issues. Never infer closure or
// assignment from an HTTP error. One scheduler observation issues at most one GET.
const issueRetryMs = 60_000;

// Use the supervisor's worker. No SQLite transaction spans the GET.
export async function startVerified(
  q: Queue,
  worker: Worker,
  { signal, request, quotaAvailable, readOpening, context }: Input & {
    context?: { modeRevision: number };
    readOpening?: OpeningReader;
    quotaAvailable: () => boolean;
  },
) {
  if (signal.aborted) return { state: "aborted" } as const;
  if (!quotaReady(quotaAvailable)) return { state: "quota" } as const;
  if (typeof request !== "function") return { state: "unconfirmed" } as const;
  const candidate = q.claimCandidate();
  if (!candidate) return { state: "idle" } as const;
  if (context && context.modeRevision !== candidate.modeRevision) {
    return { state: "stale" } as const;
  }
  if (worker.inventory().state !== "idle") {
    return { state: "unconfirmed" } as const;
  }
  try {
    const proof = q.openingProof(candidate.issue);
    const reviewed =
      proof?.source === "manual" || proof?.reportDigest !== undefined
        ? await readReviewedIssue(candidate.issue, signal, request)
        : undefined;
    const current = reviewed?.state ??
      await readIssue(candidate.issue, signal, request);
    if (signal.aborted) return { state: "aborted" } as const;
    if (candidate.updatedAt && current.updatedAt < candidate.updatedAt) {
      return { state: "stale" } as const;
    }
    if (
      current.assigned || current.state !== "open" ||
      current.updatedAt !== candidate.updatedAt ||
      (reviewed && proof && !matchesReport(proof, reviewed))
    ) {
      // Older imports with no verified baseline must be reviewed once.
      return q.deferClaim(candidate, current)
        ? { state: "held" } as const
        : { state: "stale" } as const;
    }
    if (
      proof?.source === "automatic" &&
      !await verifyOpening(q, proof, readOpening, signal, reviewed)
    ) {
      if (signal.aborted) return { state: "aborted" } as const;
      if (
        q.github.get(candidate.issue) ||
        q.get(candidate.issue)?.hold === "security"
      ) return { state: "held" } as const;
      return q.deferClaim(candidate, current)
        ? { state: "held" } as const
        : { state: "stale" } as const;
    }
    if (!quotaReady(quotaAvailable)) return { state: "quota" } as const;
    if (signal.aborted) return { state: "aborted" } as const;
    const job = worker.start(candidate);
    return job
      ? { state: "started", job } as const
      : { state: "stale" } as const;
  } catch (error) {
    if (error instanceof StartUnconfirmed) {
      return { state: "stopping" } as const;
    }
    if (error instanceof IssueReadError) {
      if (error.code === "aborted" || signal.aborted) {
        return { state: "aborted" } as const;
      }
      if (error instanceof IncompleteReport) {
        return q.deferClaim(candidate, error.state)
          ? { state: "held" } as const
          : { state: "stale" } as const;
      }
      if (
        error.code === "http" && (error.status === 404 || error.status === 410)
      ) {
        const retryAt = Date.now() + issueRetryMs;
        if (!q.deferIssueRead(candidate, error.status, retryAt)) {
          return { state: "stale" } as const;
        }
        return {
          state: "unconfirmed",
          code: error.code,
          status: error.status,
          retryAt,
        } as const;
      }
      return { state: "unconfirmed", code: error.code } as const;
    }
    throw error;
  }
}
