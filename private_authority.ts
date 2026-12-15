import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { Queue } from "./queue.ts";
import type { Acceptance, Referral } from "./private_handoff.ts";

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
  async function deliver(
    q: Queue,
    ref: Referral,
    signal: AbortSignal,
    submit: boolean,
  ) {
    const { id, issue, reference } = ref;
    const mode = q.modeRevision();
    const running = () =>
      !signal.aborted && q.mode() === "running" && q.modeRevision() === mode;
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
  return {
    submit: (q: Queue, ref: Referral, signal: AbortSignal) =>
      deliver(q, ref, signal, true),
    lookup: (q: Queue, ref: Referral, signal: AbortSignal) =>
      deliver(q, ref, signal, false),
  };
}
