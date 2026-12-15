import { repeat } from "./loop.ts";
import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { Queue } from "./queue.ts";
import type {
  Acceptance,
  PrivatePosition,
  Referral,
} from "./private_handoff.ts";

type PrivateStatus =
  | "suspended"
  | "processed"
  | "waiting"
  | "idle"
  | "unavailable";
// Explicitly selected private referral only. No report content, account,
// attachment, or public URL leaves the queue. The trusted destination
// independently verifies the receiving human before returning a receipt.
export function privateAuthority(
  config: {
    authority: string;
    origin: string;
    timeoutMs: number;
    request?: AuthorityRequest;
  },
) {
  const { authority, origin, timeoutMs, request } = config;
  if (
    typeof authority !== "string" || !/^[-a-zA-Z0-9_.:]{1,100}$/.test(authority)
  ) throw Error("Invalid private authority");
  const exchange = authorityJson(origin, timeoutMs, request);
  function active(q: Queue, signal: AbortSignal, mode: number) {
    return !signal.aborted && q.mode() === "running" &&
      q.modeRevision() === mode;
  }
  async function deliver(
    q: Queue,
    ref: Referral,
    signal: AbortSignal,
    submit: boolean,
    mode = q.modeRevision(),
  ) {
    const { id, issue, reference } = ref;
    const running = () => active(q, signal, mode);
    const ledger = q.github.referrals;
    if (!running()) return "held";
    const action = ledger.dispatch(
      { id, issue, reference },
      authority,
      origin,
      mode,
      submit,
    );
    if (!action || !running()) return "held";
    const response = await exchange(
      "/v1/referrals/" + reference,
      signal,
      action === "submit"
        ? { data: { authority, id, issue, reference } }
        : undefined,
    );
    if (
      !running() || !response || typeof response !== "object" ||
      Array.isArray(response) || Object.keys(response).length !== 7
    ) return "unconfirmed";
    return ledger.reconcile(id, {
        authority,
        lookup: () => response as Acceptance,
      }, mode)
      ? "accepted"
      : "unconfirmed";
  }
  // Only replay reads. The cursor is private and advances past unavailable
  // receipts, but never past an interrupted lookup.
  async function review(
    q: Queue,
    signal: AbortSignal,
    limit: number,
    position?: PrivatePosition,
    mode = q.modeRevision(),
  ) {
    const running = () => active(q, signal, mode);
    const after = position?.after ?? 0;
    const { page, through } = q.github.referrals.awaiting(
      authority,
      origin,
      limit,
      after,
      position?.through,
    );
    let accepted = 0, unconfirmed = 0, cursor = after;
    for (const ref of page) {
      if (!running()) break;
      const result = await deliver(q, ref, signal, false, mode);
      if (result === "accepted") accepted++;
      else if (!running()) break;
      else unconfirmed++;
      cursor = ref.id;
    }
    const stopped = !running();
    return {
      accepted,
      unconfirmed,
      stopped,
      next: stopped || (page.length === limit && cursor < through)
        ? { after: cursor, through }
        : null,
    };
  }
  return {
    review,
    async monitor(
      q: Queue,
      config: {
        limit: number;
        intervalMs: number;
        record: (state: PrivateStatus) => void;
      },
      signal: AbortSignal,
    ) {
      const { limit, intervalMs, record } = config;
      if (
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        typeof record !== "function"
      ) throw Error("Invalid private review schedule");
      const ledger = q.github.referrals;
      async function page(): Promise<PrivateStatus> {
        const mode = q.modeRevision();
        if (!active(q, signal, mode)) return "suspended";
        const { position, revision } = ledger.cursor(authority, origin);
        const result = await review(q, signal, limit, position, mode);
        if (result.stopped || !active(q, signal, mode)) return "suspended";
        if (
          (position || result.next) &&
          !ledger.advance(authority, origin, mode, revision, result.next)
        ) return "waiting";
        if (result.unconfirmed) return "waiting";
        return result.accepted ? "processed" : "idle";
      }
      await repeat(intervalMs, signal, undefined, async () => {
        const state = await page().catch(() => "unavailable" as const);
        if (!signal.aborted) {
          void Promise.resolve().then(() => record(state)).catch(() => {});
        }
      });
    },
    submit: (q: Queue, ref: Referral, signal: AbortSignal) =>
      deliver(q, ref, signal, true),
    lookup: (q: Queue, ref: Referral, signal: AbortSignal) =>
      deliver(q, ref, signal, false),
  };
}
