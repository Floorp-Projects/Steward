// Start synchronously after any durable claim. A timeout rejects the result,
// never proves that a remote write failed. Timers alone cannot catch a stall
// followed by a resolved promise in the same turn of the event loop.
export async function beforeDeadline<T>(
  expiresAt: number,
  perform: (signal: AbortSignal) => Promise<T>,
  stop?: AbortSignal,
) {
  stop?.throwIfAborted();
  const remaining = Math.ceil(expiresAt - performance.now());
  if (
    !Number.isSafeInteger(remaining) || remaining < 1 || remaining > 2147483647
  ) {
    throw Error("Service deadline unavailable");
  }
  const timeout = new AbortController();
  const signal = stop
    ? AbortSignal.any([stop, timeout.signal])
    : timeout.signal;
  const interrupted = Promise.withResolvers<never>();
  const abort = () =>
    interrupted.reject(Error("Service operation interrupted"));
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => timeout.abort(), remaining);
  try {
    const pending = (async () => await perform(signal))();
    const value = await Promise.race([pending, interrupted.promise]);
    if (signal.aborted || performance.now() >= expiresAt) {
      throw Error("Service operation expired");
    }
    return value;
  } catch (error) {
    // Preserve definitive failures only within the original time budget.
    if (performance.now() >= expiresAt) timeout.abort();
    if (signal.aborted) throw Error("Service operation interrupted");
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
