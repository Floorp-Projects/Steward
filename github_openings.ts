import type { Opening } from "./github_intake.ts";
import { beforeDeadline } from "./service_deadline.ts";
import type { ClassificationRef } from "./github_opening_store.ts";
import { type IssueState, readOpeningReport } from "./github_reader.ts";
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
  // Require cross-source agreement when the authority implements our digest.
  reportFormat?: "manual-v1";
  // Use an approved classifier independent of the Issue and webhook. On
  // EVERY call it must independently re-read the latest complete content,
  // including any changes made within the same timestamp second, and bind
  // its verdict to that exact digest and an immutable record ID. The input
  // contains metadata only. Never return text, accounts or a service URL.
  classify: (
    subject: Readonly<OpeningSubject>,
    signal: AbortSignal,
    ref: Readonly<ClassificationRef>,
  ) => Promise<OpeningDecision | null>;
  // Read-only, definitive outcome of the original immutable request.
  // "never-started" requires proof that the request cannot run later.
  // Unavailable or missing results must return null.
  lookup?: (
    subject: Readonly<OpeningSubject>,
    signal: AbortSignal,
    ref: Readonly<ClassificationRef>,
  ) => Promise<
    (
      & ClassificationRef
      & { authority: string }
      & (
        | { state: "decided"; decision: OpeningDecision }
        | { state: "never-started" }
      )
    ) | null
  >;
  limit: number;
  after?: number;
  timeoutMs: number;
};

function sameTarget(opening: Opening, latest: IssueState) {
  return opening.issue === latest.issue && latest.state === "open" &&
    opening.assigned === latest.assigned &&
    opening.updatedAt === latest.updatedAt;
}

function decision(
  subject: Readonly<OpeningSubject>,
  authority: string,
  result: OpeningDecision | null,
) {
  if (
    !result || result.authority !== authority ||
    result.repo !== subject.repo || result.issue !== subject.issue ||
    result.revision !== subject.revision ||
    result.updatedAt !== subject.updatedAt ||
    result.state !== subject.state || result.assigned !== subject.assigned ||
    result.author !== subject.author || !Number.isSafeInteger(result.record) ||
    result.record <= 0 ||
    typeof result.contentDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(result.contentDigest) ||
    (result.verdict !== "security" && result.verdict !== "normal" &&
      result.verdict !== "unknown")
  ) return null;
  if (result.verdict === "unknown") return "unknown" as const;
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

// Only the original receipt can resolve a crash while waiting for the
// classifier. This is also callable by private review after a later edit.
// A successful lookup cannot approve anything by itself.
export async function reconcileOpening(
  q: Queue,
  issue: number,
  options: Pick<OpeningOptions, "authority" | "lookup">,
  signal: AbortSignal,
  deadline = performance.now() + 10000,
  expected?: ClassificationRef,
) {
  const mode = q.modeRevision();
  const store = q.github.openingClaims, prior = store.get(issue);
  if (
    !prior || prior.phase !== "checking" || prior.expires > Date.now() ||
    prior.authority !== options.authority || !options.lookup ||
    (expected &&
      (expected.reservation !== prior.reservation ||
        expected.step !== prior.step)) ||
    signal.aborted ||
    q.mode() !== "running"
  ) return false;
  const subject = Object.freeze({
    issue,
    revision: prior.revision,
    updatedAt: prior.updatedAt,
    assigned: prior.assigned,
    author: prior.author,
    repo: REPO,
    state: "open" as const,
  });
  const ref = Object.freeze({
    reservation: prior.reservation,
    step: prior.step,
  });
  const lookup = options.lookup;
  let result;
  try {
    result = await beforeDeadline(
      deadline,
      (s) => lookup(subject, s, ref),
      signal,
    );
  } catch {
    return false;
  }
  if (
    !result || result.reservation !== ref.reservation ||
    result.step !== ref.step ||
    result.authority !== prior.authority
  ) return false;
  const active = current(q, mode, signal) && performance.now() < deadline;
  if (result.state === "never-started") {
    return active && store.settle(ref, null);
  }
  if (result.state !== "decided") return false;
  const proof = decision(subject, prior.authority, result.decision);
  // Match a direct undecided reply. The request is accounted for, but
  // the caller must hold this pass instead of starting another request.
  if (proof === "unknown") {
    if (active) store.deferToOperator(ref);
    return false;
  }
  return !!proof &&
    (active || proof.verdict === "security") && store.settle(ref, proof);
}

// After the deadline only the private classification barrier can be
// resolved. Recheck the reservation between reads so an edit, assignment
// or operator decision stops further collection for that opening.
async function inspect(
  q: Queue,
  opening: Opening,
  mode: number,
  options: OpeningOptions,
  signal: AbortSignal,
  reservation: string,
  deadline: number,
) {
  const store = q.github.openingClaims;
  const active = () => {
    if (!current(q, mode, signal) || performance.now() >= deadline) {
      return false;
    }
    const row = store.get(opening.issue);
    return row?.reservation === reservation && row.expires > Date.now() &&
      q.github.get(opening.issue)?.revision === opening.revision;
  };
  if (!active()) return null;
  const { state: first, digest: firstDigest } = await readOpeningReport(
    opening.issue,
    signal,
    options.request,
  );
  if (!active() || !sameTarget(opening, first)) return null;
  const subject = Object.freeze(
    { ...opening, repo: REPO, state: "open", author: first.author } as const,
  );
  async function classify() {
    const ref = store.begin(subject, reservation, mode);
    if (!ref) return null;
    const result = await options.classify(subject, signal, ref);
    const proof = decision(subject, options.authority, result);
    // A complete, explicitly undecided record can be reviewed by an
    // operator. A missing or malformed reply still needs reconciliation.
    if (!proof) return null;
    // The original callback can close its own outstanding request after
    // expiry. Only an active review may use it to queue a job. A late
    // security finding remains private across retries.
    if (proof === "unknown") {
      store.deferToOperator(ref);
      return null;
    }
    return store.settle(ref, proof) ? proof : null;
  }
  const initial = await classify();
  if (!active() || !initial) return null;
  if (initial.verdict === "security") {
    return { snapshot: first, proof: initial };
  }
  const { state: latest, digest: latestDigest } = await readOpeningReport(
    opening.issue,
    signal,
    options.request,
  );
  if (
    !active() || !sameTarget(opening, latest) || first.author !== latest.author
  ) return null;
  const final = await classify();
  if (!active() || !final) return null;
  if (
    final.verdict === "normal" &&
    (firstDigest === null || firstDigest !== latestDigest ||
      (options.reportFormat === "manual-v1" &&
        final.contentDigest !== latestDigest) ||
      final.record !== initial.record ||
      final.contentDigest !== initial.contentDigest)
  ) return null;
  return {
    snapshot: latest,
    proof: final,
    reportDigest: final.verdict === "normal"
      ? latestDigest ?? undefined
      : undefined,
  };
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
  const expires = Date.now() + options.timeoutMs;
  const deadline = performance.now() + options.timeoutMs;
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const store = q.github.openingClaims;
  let reservation: string | undefined;
  try {
    const { issue, revision } = opening;
    let prior = store.get(issue);
    if (prior?.phase === "reading" && prior.expires > Date.now()) return "held";
    if (prior?.phase === "checking") {
      if (
        !await Promise.race([
          reconcileOpening(q, issue, options, combined, deadline),
          stopped.promise,
        ])
      ) return "held";
      prior = store.get(issue);
    }
    if (
      !current(q, mode, combined) || Date.now() >= expires ||
      performance.now() >= deadline
    ) return "held";
    if (prior?.phase === "security") {
      if (
        prior.authority !== options.authority || !prior.record ||
        !prior.contentDigest || prior.revision !== revision
      ) return "held";
      return q.github.confirm(issue, revision, "security", {
        issue,
        state: "open",
        assigned: opening.assigned,
        updatedAt: opening.updatedAt,
        author: prior.author,
      }, {
        authority: prior.authority,
        record: prior.record,
        contentDigest: prior.contentDigest,
        modeRevision: mode,
        reservation: prior.reservation,
      });
    }
    reservation = store.reserve(opening, options.authority, mode, expires);
    if (!reservation) return "held";
    const result = await Promise.race([
      inspect(q, opening, mode, options, combined, reservation, deadline),
      stopped.promise,
    ]);
    if (
      !result || !current(q, mode, combined) || Date.now() >= expires ||
      performance.now() >= deadline
    ) {
      return "held";
    }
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
        reportDigest: result.reportDigest,
        modeRevision: mode,
        reservation,
      },
    );
  } catch {
    return "held";
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", interrupt);
    if (reservation) store.release(reservation);
  }
}

// One bounded sweep over first deliveries and read-only receipt checks. Pass next as after on the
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
    (options.reportFormat !== undefined &&
      options.reportFormat !== "manual-v1") ||
    typeof options.authority !== "string" ||
    !/^[\w.:-]{1,100}$/.test(options.authority) ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 ||
    options.timeoutMs > 2147483647
  ) throw Error("Invalid opening review policy");
  const mode = q.modeRevision();
  const counts = { queued: 0, assigned: 0, isolated: 0, held: 0 };
  let cursor = options.after ?? 0;
  // Read the two work lists and existing manual holds at one SQLite
  // snapshot. Manual reviews contribute to held, never to the work limit.
  // End the transaction before making any external request.
  const { candidates, deferred } = q.readView(() => {
    const fresh = q.github.openings(options.limit, cursor);
    const receipts = options.lookup
      ? q.github.openingClaims.superseded(
        options.authority,
        cursor,
        options.limit,
      )
      : [];
    const candidates = [...fresh, ...receipts].sort((a, b) => a.issue - b.issue)
      .slice(0, options.limit);
    const through = candidates.length === options.limit
      ? candidates.at(-1)!.issue
      : undefined;
    return {
      candidates,
      deferred: q.github.manualIntakeCount(cursor, through),
    };
  });
  for (const opening of candidates) {
    if (!current(q, mode, signal)) break;
    if ("reservation" in opening) {
      // The newer revision still needs a private operator decision.
      await reconcileOpening(
        q,
        opening.issue,
        options,
        signal,
        performance.now() + options.timeoutMs,
        opening,
      );
      cursor = opening.issue;
      counts.held++;
      continue;
    }
    const result = await review(q, opening, mode, options, signal);
    cursor = opening.issue;
    if (result === "queued" || result === "assigned") counts[result]++;
    else if (result === "security") counts.isolated++;
    else counts.held++;
  }
  const stopped = !current(q, mode, signal);
  if (!stopped) counts.held += deferred;
  const next = stopped || candidates.length === options.limit ? cursor : null;
  return { ...counts, next, stopped };
}
