// Count only deliveries. Health probes must stay responsive during a drain.
// Bound simultaneous body buffers per listener; the byte and read deadlines
// remain per delivery in readWebhookBody.
export function intakeListener(
  receive: (req: Request) => Promise<Response>,
  limit = 16,
) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw Error("Invalid intake concurrency");
  }
  let active = 0, draining = false;
  const drained = Promise.withResolvers<void>();
  return {
    get active() {
      return active;
    },
    drain() {
      draining = true;
      if (active === 0) drained.resolve();
      return drained.promise;
    },
    async handle(req: Request) {
      const path = new URL(req.url).pathname;
      const delivery = path === "/hooks/github" && req.method === "POST";
      if (
        (delivery || (path === "/readyz" && req.method === "GET")) &&
        (draining || active >= limit)
      ) {
        if (req.body && !req.body.locked) {
          void req.body.cancel().catch(() => {});
        }
        return new Response(null, { status: 503 });
      }
      if (!delivery) return await receive(req);
      active++;
      try {
        return await receive(req);
      } finally {
        active--;
        if (draining && active === 0) drained.resolve();
      }
    },
  };
}
