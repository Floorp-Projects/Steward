import { captureWindow } from "./formal_window.ts";
import {
  formalExpired,
  formalReviewState,
  type FormalSources,
} from "./formal_qa.ts";
import { readMergeParents, readPublicGitHub } from "./github_reader.ts";
import { timestamp } from "./github_intake.ts";
import { type Queue, REPO } from "./queue.ts";
import type { Locale } from "./public_reply.ts";

export type MergePolicy = {
  targetBranch: string;
  // A trusted directory confirms human authority as of the merge. It returns
  // an audit reference, never a login or a raw profile.
  authority: (
    userId: number,
    mergedAt: string,
    commit: string,
    target: Readonly<
      {
        issue: number;
        pr: number;
        sha: string;
        branch: string;
        signal: AbortSignal;
      }
    >,
  ) => Promise<
    | string
    | { reference: string; validUntil: number; authorityDigest: string }
    | null
  >;
};

type Pull = {
  number?: unknown;
  state?: unknown;
  draft?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  merge_commit_sha?: unknown;
  merged_by?: { type?: unknown; id?: unknown };
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } };
  base?: { ref?: unknown; repo?: { full_name?: unknown } };
};

// No merge request is issued. The approved PR number comes from the persisted
// QA record. A merge commit and the tested head need not have the same SHA.
export async function inspectHumanMerge(
  q: Queue,
  issue: number,
  locale: Locale,
  policy: MergePolicy,
  sources: FormalSources,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<"merged" | "pending" | "changed" | "stale" | "unavailable"> {
  const revision = q.revision(issue), modeRevision = q.modeRevision();
  const proof = q.reviewProof(issue);
  const branch = policy.targetBranch;
  const changed = () =>
    signal.aborted || formalExpired(sources) || q.mode() !== "running" ||
    q.modeRevision() !== modeRevision ||
    q.revision(issue) !== revision || q.github.restricted(issue) ||
    q.get(issue)?.stage !== "review";
  if (
    !proof || proof.originsChanged || !branch.trim() || changed()
  ) return "pending";
  try {
    const pull = await readPublicGitHub(
      `pulls/${proof.pr}`,
      signal,
      request,
    ) as Pull;
    const id = pull?.merged_by?.id,
      mergedAt = pull?.merged_at,
      commit = pull?.merge_commit_sha;
    if (
      changed() || pull?.number !== proof.pr || pull.state !== "closed" ||
      pull.merged !== true || pull.draft !== false ||
      pull.head?.repo?.full_name !== REPO ||
      pull.head.ref !== "steward/" + issue || pull.head.sha !== proof.sha ||
      pull.base?.repo?.full_name !== REPO ||
      pull.base.ref !== branch ||
      pull.merged_by?.type !== "User" || typeof id !== "number" ||
      !Number.isSafeInteger(id) || id <= 0 ||
      !timestamp(mergedAt) || Date.parse(mergedAt) > Date.now() ||
      typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)
    ) return "pending";
    // The moving target branch name cannot establish which base was merged.
    // Squash and rebase require separate evidence and stay pending.
    const parents = await readMergeParents(commit, signal, request);
    if (
      !parents || parents[0] !== proof.provenance.base ||
      parents[1] !== proof.sha || changed()
    ) return "pending";
    const granted = await policy.authority(id, mergedAt, commit, {
      issue,
      pr: proof.pr,
      sha: proof.sha,
      branch,
      signal,
    });
    if (!granted) return "pending";
    const authority = typeof granted === "string" ? granted : granted.reference;
    const permit = typeof granted === "string" ? undefined : {
      validUntil: granted.validUntil,
      authorityDigest: granted.authorityDigest,
    };
    if (
      permit &&
      (!Number.isSafeInteger(permit.validUntil) || formalExpired(permit) ||
        typeof permit.authorityDigest !== "string" ||
        !/^sha256:[0-9a-f]{64}$/.test(permit.authorityDigest))
    ) return "pending";
    const permitEnd = permit
      ? performance.now() + (permit.validUntil - Date.now())
      : Infinity;
    if (
      typeof authority !== "string" || !/^[\w.:-]{1,128}$/.test(authority) ||
      changed()
    ) return "pending";
    const review = await formalReviewState(q, issue, sources);
    if (review !== "same") return review;
    if (changed()) return "stale";
    const window = captureWindow(sources, signal);
    return q.finish(issue, proof.sha, locale, {
        revision,
        modeRevision,
        pr: proof.pr,
        run: proof.run,
        parents,
        commit,
        mergedAt,
        authority,
        ...(permit ? { authorityDigest: permit.authorityDigest } : {}),
      }, {
        ...window,
        validUntil: Math.min(
          window.validUntil ?? Infinity,
          permit?.validUntil ?? Infinity,
        ),
        expiresAt: Math.min(window.expiresAt ?? Infinity, permitEnd),
      })
      ? "merged"
      : "pending";
  } catch {
    return "pending";
  }
}
export async function confirmHumanMerge(
  ...args: Parameters<typeof inspectHumanMerge>
) {
  return await inspectHumanMerge(...args) === "merged";
}
