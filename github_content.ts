import { readOpeningReport, type readReviewedIssue } from "./github_reader.ts";
import type { OpeningDecision } from "./github_openings.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { type Queue, REPO } from "./queue.ts";

type Proof = NonNullable<ReturnType<Queue["openingProof"]>>;
// A read-only authority must fetch the latest complete report before
// returning its corresponding decision. Do not send the expected hash.
type Observation = Omit<OpeningDecision, "state"> & {
  state: "open" | "closed";
};
export type AutomaticReader = (
  issue: number,
  signal: AbortSignal,
) => Promise<Observation | null>;

export type OpeningReader = AutomaticReader | {
  manual: typeof fetch;
  automatic?: AutomaticReader;
};
export function canVerify(proof: Proof, read: OpeningReader | undefined) {
  const report = typeof read === "object" && typeof read?.manual === "function";
  if (proof.source === "manual") return report;
  return (proof.reportDigest === undefined || report) &&
    (typeof read === "function" || typeof read?.automatic === "function");
}
export function matchesReport(
  proof: Proof,
  current: Awaited<ReturnType<typeof readReviewedIssue>>,
) {
  return proof.issue === current.state.issue &&
    proof.updatedAt === current.state.updatedAt &&
    proof.state === current.state.state &&
    proof.assigned === current.state.assigned &&
    (proof.source === "manual" ? proof.contentDigest : proof.reportDigest) ===
      current.contentDigest;
}

export function compareAutomatic(
  proof: Extract<Proof, { source: "automatic" }>,
  value: Observation | null,
  updatedAt = proof.updatedAt,
) {
  if (
    !value || value.repo !== REPO || value.issue !== proof.issue ||
    value.authority !== proof.authority || value.revision !== proof.revision ||
    value.verdict === "unknown"
  ) return "unavailable";
  if (value.verdict === "security") return "security";
  return value.verdict === "normal" && value.state === proof.state &&
      value.assigned === proof.assigned &&
      value.updatedAt === updatedAt && value.record === proof.record &&
      value.contentDigest === proof.contentDigest
    ? "same"
    : "changed";
}

export async function verifyOpening(
  q: Queue,
  proof: Proof,
  read: OpeningReader | undefined,
  signal: AbortSignal,
  preflight?: Awaited<ReturnType<typeof readReviewedIssue>>,
) {
  const {
    issue,
    revision,
    assigned,
    updatedAt,
  } = proof;
  if (!read || signal.aborted || q.openingProof(issue)?.id !== proof.id) {
    return false;
  }
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, signal]);
  try {
    if (proof.source === "manual" || proof.reportDigest !== undefined) {
      let current = preflight;
      if (!current) {
        if (typeof read === "function" || typeof read.manual !== "function") {
          return false;
        }
        const { state, digest } = await readOpeningReport(
          issue,
          combined,
          read.manual,
        );
        current = { state, contentDigest: digest ?? "" };
      }
      if (
        combined.aborted || q.openingProof(issue)?.id !== proof.id ||
        current.state.updatedAt < updatedAt
      ) return false;
      if (!current.contentDigest || !matchesReport(proof, current)) {
        q.github.observe({
          ...current.state,
          action: "edited",
          delivery: "preflight/" + crypto.randomUUID(),
        }, revision);
        return false;
      }
      if (proof.source === "manual") return true;
    }
    const automatic = typeof read === "function" ? read : read.automatic;
    if (!automatic) return false;
    const value = await beforeDeadline(
      performance.now() + 10000,
      (s) => automatic(issue, s),
      combined,
    );
    if (combined.aborted || q.openingProof(issue)?.id !== proof.id) {
      return false;
    }
    const result = compareAutomatic(proof, value);
    if (
      result === "security" && value &&
      q.github.quarantineAutomatic(proof.id, value)
    ) return false;
    if (result !== "changed" && result !== "security") return result === "same";
    // No webhook may have arrived yet. Reuse intake suspension, never infer
    // closure or apply a new classification from the content check itself.
    q.github.observe({
      issue,
      action: "edited",
      assigned,
      updatedAt,
      state: proof.state === "closed" ? "closed" : "open",
      delivery: "preflight/" + crypto.randomUUID(),
    }, revision);
    return false;
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}
