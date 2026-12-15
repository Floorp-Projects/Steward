// Approval has both a monotonic operation budget and an absolute identity
// expiry. Read both after any wait for the SQLite writer. Never persist a
// performance.now() value or a process-local cancellation signal.
export interface FormalWindow {
  readonly currentSweep?: () => boolean;
  readonly signal?: AbortSignal;
  readonly expiresAt?: number;
  readonly validUntil?: number;
}
export function formalExpired(
  { currentSweep, signal, expiresAt, validUntil }: FormalWindow,
) {
  return signal?.aborted === true ||
    (currentSweep !== undefined && !currentSweep()) ||
    (expiresAt !== undefined && !(performance.now() < expiresAt)) ||
    (validUntil !== undefined && !(Date.now() < validUntil));
}
export function captureWindow(
  source: FormalWindow,
  stop?: AbortSignal,
): FormalWindow {
  const { signal, expiresAt, validUntil } = source;
  return {
    currentSweep: source.currentSweep,
    expiresAt,
    validUntil,
    signal: stop && signal && stop !== signal
      ? AbortSignal.any([signal, stop])
      : stop ?? signal,
  };
}
