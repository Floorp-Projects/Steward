import type { Opening } from "./github_intake.ts";
import { type IssueState, readIssue } from "./github_reader.ts";
import { type Queue, REPO } from "./queue.ts";

export type OpeningSubject = Opening & {
  repo: typeof REPO;
  state: "open";
  author: IssueState["author"];
};
export type OpeningDecision = OpeningSubject & {
  authority: string;
  record: number;
  contentDigest: string;
  verdict: "normal" | "security" | "unknown";
};
export type OpeningOptions = {
  request: typeof fetch;
  authority: string;
  // Use an approved classifier independent of the Issue and webhook. On
  // EVERY call it must independently re-read the latest complete content,
  // including any changes made within the same timestamp second, and bind
  // its verdict to that exact digest and an immutable record ID. The input
  // contains metadata only. Never return text, accounts or a service URL.
  classify: (
    subject: Readonly<OpeningSubject>,
    signal: AbortSignal,
  ) => Promise<OpeningDecision | null>;
  limit: number;
  after?: number;
  timeoutMs: number;
};

function sameTarget(opening: Opening, latest: IssueState) {
  return opening.issue === latest.issue && latest.state === "open" &&
    opening.assigned === latest.assigned &&
    opening.updatedAt === latest.updatedAt;
}

async function decision(
  subject: Readonly<OpeningSubject>,
  options: OpeningOptions,
  signal: AbortSignal,
) {
  const result = await options.classify(subject, signal);
  if (
    !result || result.authority !== options.authority ||
    result.repo !== subject.repo || result.issue !== subject.issue ||
    result.revision !== subject.revision ||
    result.updatedAt !== subject.updatedAt ||
    result.state !== subject.state || result.assigned !== subject.assigned ||
    result.author !== subject.author || !Number.isSafeInteger(result.record) ||
    result.record <= 0 ||
    typeof result.contentDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(result.contentDigest) ||
    (result.verdict !== "security" && result.verdict !== "normal")
  ) return null;
  return {
    authority: result.authority,
    record: result.record,
    contentDigest: result.contentDigest,
    verdict: result.verdict,
  };
}

function current(q: Queue, mode: number, signal: AbortSignal) {
  return !signal.aborted && q.mode() === "running" && q.modeRevision() === mode;
}

// No writes can be performed by a late result after the caller's deadline.
// Recheck the local reservation between reads so an edit, assignment or
// operator decision stops further collection for that opening.
async function inspect(
  q: Queue,
  opening: Opening,
  mode: number,
  options: OpeningOptions,
  signal: AbortSignal,
) {
  const active = () =>
    current(q, mode, signal) &&
    q.github.get(opening.issue)?.revision === opening.revision;
  if (!active()) return null;
  const first = await readIssue(opening.issue, signal, options.request);
  if (!active() || !sameTarget(opening, first)) return null;
  const subject = Object.freeze(
    { ...opening, repo: REPO, state: "open", author: first.author } as const,
  );
  const initial = await decision(subject, options, signal);
  if (!active() || !initial) return null;
  if (initial.verdict === "security") {
    return { snapshot: first, proof: initial };
  }
  const latest = await readIssue(opening.issue, signal, options.request);
  if (
    !active() || !sameTarget(opening, latest) || first.author !== latest.author
  ) return null;
  const final = await decision(subject, options, signal);
  if (!active() || !final) return null;
  if (
    final.verdict === "normal" && (final.record !== initial.record ||
      final.contentDigest !== initial.contentDigest)
  ) return null;
  return { snapshot: latest, proof: final };
}

async function review(
  q: Queue,
  opening: Opening,
  mode: number,
  options: OpeningOptions,
  signal: AbortSignal,
) {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const stopped = Promise.withResolvers<null>();
  const interrupt = () => stopped.resolve(null);
  combined.addEventListener("abort", interrupt, { once: true });
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const result = await Promise.race([
      inspect(q, opening, mode, options, combined),
      stopped.promise,
    ]);
    if (!result || !current(q, mode, combined)) return "held";
    const { snapshot, proof } = result;
    return q.github.confirm(
      opening.issue,
      opening.revision,
      proof.verdict,
      snapshot,
      {
        authority: proof.authority,
        record: proof.record,
        contentDigest: proof.contentDigest,
        modeRevision: mode,
      },
    );
  } catch {
    return "held";
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", interrupt);
  }
}

// One bounded sweep over first deliveries only. Pass next as after on the
// next call until null, then restart at zero. The cursor is internal to the
// intake worker. Neither review references nor classification data are public.
export async function reviewOpenings(
  q: Queue,
  input: OpeningOptions,
  signal: AbortSignal,
) {
  const options = { ...input };
  if (
    typeof options.request !== "function" ||
    typeof options.classify !== "function" ||
    typeof options.authority !== "string" ||
    !/^[\w.:-]{1,100}$/.test(options.authority) ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 ||
    options.timeoutMs > 2147483647
  ) throw Error("Invalid opening review policy");
  const mode = q.modeRevision();
  const counts = { queued: 0, assigned: 0, isolated: 0, held: 0 };
  let cursor = options.after ?? 0;
  const candidates = q.github.openings(options.limit, cursor);
  for (const opening of candidates) {
    if (!current(q, mode, signal)) break;
    const result = await review(q, opening, mode, options, signal);
    cursor = opening.issue;
    if (result === "queued" || result === "assigned") counts[result]++;
    else if (result === "security") counts.isolated++;
    else counts.held++;
  }
  const stopped = !current(q, mode, signal);
  const next = stopped || candidates.length === options.limit ? cursor : null;
  return { ...counts, next, stopped };
}
