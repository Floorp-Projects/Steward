import type { OpeningDecision } from "./github_openings.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { type Queue, REPO } from "./queue.ts";

type Proof = NonNullable<ReturnType<Queue["openingProof"]>>;
// A read-only authority must fetch the latest complete report before
// returning its corresponding decision. Do not send the expected hash.
export type OpeningReader = (
  issue: number,
  signal: AbortSignal,
) => Promise<OpeningDecision | null>;

export async function verifyOpening(
  q: Queue,
  proof: Proof,
  read: OpeningReader | undefined,
  signal: AbortSignal,
) {
  const {
    issue,
    revision,
    assigned,
    updatedAt,
    authority,
    record,
    contentDigest,
  } = proof;
  if (!read || signal.aborted || q.openingProof(issue)?.id !== proof.id) {
    return false;
  }
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, signal]);
  try {
    const value = await beforeDeadline(
      performance.now() + 10000,
      (s) => read(issue, s),
      combined,
    );
    if (combined.aborted || q.openingProof(issue)?.id !== proof.id) {
      return false;
    }
    if (
      !value || value.repo !== REPO || value.issue !== issue ||
      value.authority !== authority ||
      value.revision !== revision || value.verdict === "unknown"
    ) return false;
    if (
      value.verdict === "normal" && value.state === "open" &&
      value.assigned === assigned &&
      value.updatedAt === updatedAt && value.record === record &&
      value.contentDigest === contentDigest
    ) return true;
    // No webhook may have arrived yet. Reuse intake suspension, never infer
    // closure or apply a new classification from the content check itself.
    q.github.observe({
      issue,
      action: "edited",
      assigned,
      updatedAt,
      state: "open",
      delivery: "preflight/" + crypto.randomUUID(),
    });
    return false;
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}
