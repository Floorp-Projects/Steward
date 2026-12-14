type Transport = (request: Request) => Promise<Response>;

// No mutation is abandoned on shutdown. Its existing transport deadline
// still applies. If a subsequent confirmation GET is interrupted the saved
// intent remains uncertain until the next pass.
export function deliveryTransport(
  send: Transport,
  stop: AbortSignal,
  current: () => boolean,
): Transport {
  return async (request) => {
    if (request.method !== "GET") return await send(request);
    const signal = AbortSignal.any([stop, request.signal]);
    signal.throwIfAborted();
    if (!current()) throw Error("Delivery pass ended");
    const req = new Request(request, { signal });
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(Error("Read cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      const pending = (async () => await send(req))().then((response) => {
        // Validate before wrapping a body, which would erase fetch metadata.
        if (
          signal.aborted || response.redirected ||
          (response.url && response.url !== req.url)
        ) {
          void response.body?.cancel().catch(() => {});
          throw Error("Unconfirmed response");
        }
        return response;
      });
      const response = await Promise.race([pending, cancelled.promise]);
      if (!response.body) return response;
      // Forward cancellation even for an injected reader which ignores req.signal.
      const stream = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>(),
        { signal },
      );
      return new Response(stream, {
        status: response.status,
        headers: response.headers,
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}
