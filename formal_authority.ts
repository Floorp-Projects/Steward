import { exactFields as shape } from "./unique_json.ts";
import { createHash } from "node:crypto";
import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import { type ActorDirectory, actorIndex } from "./formal_actors.ts";
import { timestamp } from "./github_time.ts";
import type { MergePolicy } from "./github_merge.ts";
import type { Review, Verification } from "./formal_qa.ts";
import type { FormalInputs } from "./formal_sources.ts";
import { REPO } from "./queue.ts";
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export type FormalAuthorityConfig = {
  authority: string;
  origin: string;
  maxAgeMs: number;
  timeoutMs: number;
  request?: AuthorityRequest;
};
function providerDigest(config: FormalAuthorityConfig) {
  return "sha256:" +
    createHash("sha256").update(
      JSON.stringify([config.origin, config.authority]),
    ).digest("hex");
}
export function qaReader(config: FormalAuthorityConfig) {
  const { authority, origin, maxAgeMs, timeoutMs, request } = config;
  if (
    typeof authority !== "string" || !/^[-\w.:]{1,100}$/.test(authority) ||
    !positive(maxAgeMs) || maxAgeMs > 2147483647
  ) throw Error("Invalid QA authority");
  const get = authorityJson(origin, timeoutMs, request);
  return async function read(
    issue: number,
    kind:
      | "actors"
      | "pull"
      | "verification"
      | "review"
      | "merge"
      | "definition"
      | "change"
      | `runs/${number}/${number}`
      | `results/${number}/${number}`
      | `index/${number}/${number}`,
    signal: AbortSignal,
  ) {
    if (!positive(issue) || signal.aborted) return null;
    const nonce = crypto.randomUUID(), start = performance.now();
    const result = await get("/v1/qa/" + issue + "/" + kind, signal, { nonce });
    if (
      !shape(result, [
        "authority",
        "repo",
        "issue",
        "nonce",
        "observed",
        "expires",
        "value",
      ]) ||
      result.authority !== authority || result.repo !== REPO ||
      result.issue !== issue || result.nonce !== nonce ||
      !positive(result.observed) || !positive(result.expires)
    ) return null;
    const now = Date.now();
    const validUntil = Math.min(result.expires, result.observed + maxAgeMs);
    if (
      signal.aborted || result.observed > now || validUntil <= now ||
      performance.now() - start >= maxAgeMs
    ) return null;
    return { validUntil, observed: result.observed, value: result.value };
  };
}
// Normalized, read-only decisions from an independent QA authority.
export function formalAuthority(
  config: FormalAuthorityConfig,
): Required<Pick<FormalInputs, "actors" | "pullState">> {
  const { origin, authority } = config;
  const read = qaReader(config);
  return {
    async actors(issue, signal) {
      const result = await read(issue, "actors", signal);
      if (!result || !shape(result.value, ["revision", "bindings"])) {
        return null;
      }
      const { revision, bindings } = result.value;
      if (
        !Array.isArray(bindings) ||
        !bindings.every((b) => shape(b, ["role", "handle", "actor"]))
      ) return null;
      const directory = {
        issue,
        revision,
        bindings,
        expiresAt: result.validUntil,
      } as ActorDirectory;
      try {
        await actorIndex(issue, directory);
        if (signal.aborted || Date.now() >= result.validUntil) return null;
        // Even identical aliases must be reapproved after changing authorities.
        directory.revision = "sha256:" +
          createHash("sha256").update(
            JSON.stringify([origin, authority, revision]),
          ).digest("hex");
        return directory;
      } catch {
        return null;
      }
    },
    async pullState(issue, signal) {
      const result = await read(issue, "pull", signal);
      if (!result) return null;
      const { value, validUntil } = result;
      const keys = ["pr", "sha", "complete", "status"];
      if (!shape(value, keys) && !shape(value, [...keys, "eventId"])) {
        return null;
      }
      const { pr, sha, status, eventId } = value;
      if (
        !positive(pr) || value.complete !== true || typeof sha !== "string" ||
        !/^[a-f0-9]{40}$/.test(sha)
      ) return null;
      const subject = {
        repo: REPO,
        pr,
        sha,
        issue,
        complete: true,
        validUntil,
      } as const;
      if (
        (status === "clear" || status === "merged") &&
        !Object.hasOwn(value, "eventId")
      ) return { ...subject, status };
      if (
        (status === "conflict" || status === "changes-requested") &&
        positive(eventId)
      ) return { ...subject, status, eventId };
      return null;
    },
  };
}
const alias = (value: unknown) =>
  typeof value === "string" && /^[\w.:-]{1,128}$/.test(value);
function finding(value: unknown) {
  return shape(value, ["caseIndex", "outcome"]) &&
    typeof value.caseIndex === "number" &&
    Number.isSafeInteger(value.caseIndex) && value.caseIndex >= 0 &&
    (value.outcome === "passed" || value.outcome === "failed" ||
      value.outcome === "pending");
}
function decision(value: unknown, extra: string[]) {
  return shape(value, ["id", "actor", "context", ...extra]) &&
    alias(value.id) && alias(value.actor) &&
    typeof value.context === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(value.context);
}
// Keep the identity of each decision source in the review proof. Installing
// a replacement authority cannot silently renew the old provider's decision.
export function formalDecisions(
  config: FormalAuthorityConfig,
): Pick<FormalInputs, "verification" | "review"> {
  const read = qaReader(config);
  const authorityDigest = providerDigest(config);
  return {
    async verification(issue, signal) {
      const result = await read(issue, "verification", signal);
      if (!result || !decision(result.value, ["criteria", "regression"])) {
        return null;
      }
      const v = result.value as Verification;
      if (
        !Array.isArray(v.criteria) || !v.criteria.length ||
        !v.criteria.every(finding) || !finding(v.regression)
      ) return null;
      return { ...v, authorityDigest, validUntil: result.validUntil };
    },
    async review(issue, signal) {
      const result = await read(issue, "review", signal);
      if (!result || !decision(result.value, ["verdict", "unresolvedMajor"])) {
        return null;
      }
      const v = result.value as Review;
      if (
        !["approved", "changes_requested", "pending"].includes(v.verdict) ||
        !Number.isSafeInteger(v.unresolvedMajor) || v.unresolvedMajor < 0
      ) return null;
      return { ...v, authorityDigest, validUntil: result.validUntil };
    },
  };
}
export function mergeAuthority(
  config: FormalAuthorityConfig,
): MergePolicy["authority"] {
  const read = qaReader(config);
  const authorityDigest = providerDigest(config);
  return async (
    userId,
    mergedAt,
    commit,
    { issue, pr, sha, branch, signal },
  ) => {
    if (
      !positive(userId) || !positive(pr) || !timestamp(mergedAt) ||
      !branch.trim() || !/^[a-f0-9]{40}$/.test(sha) ||
      !/^[a-f0-9]{40}$/.test(commit)
    ) return null;
    const result = await read(issue, "merge", signal);
    if (
      !result ||
      !shape(result.value, [
        "userId",
        "mergedAt",
        "commit",
        "pr",
        "sha",
        "branch",
        "allowed",
        "reference",
      ])
    ) return null;
    const v = result.value;
    if (
      result.observed < Date.parse(mergedAt) || v.userId !== userId ||
      v.mergedAt !== mergedAt || v.commit !== commit ||
      v.pr !== pr || v.sha !== sha || v.branch !== branch ||
      v.allowed !== true || typeof v.reference !== "string" ||
      !alias(v.reference)
    ) return null;
    return {
      reference: v.reference,
      validUntil: result.validUntil,
      authorityDigest,
    };
  };
}
