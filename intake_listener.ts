import { pulseMs } from "./intake_observations.ts";
import type { ServiceObservations } from "./service_observations.ts";

export function monitoredListener(
  receive: (req: Request) => Promise<Response>,
  observations: ServiceObservations,
  limit = 16,
) {
  const listener = intakeListener(receive, limit);
  const record = observations.receiver();
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    drain() {
      clearInterval(timer);
      record.drain();
      return listener.drain();
    },
    get active() {
      return listener.active;
    },
    start() {
      if (timer !== undefined) return;
      record.pulse();
      timer = setInterval(record.pulse, pulseMs);
    },
    stop() {
      clearInterval(timer);
      record.stop();
    },
    async handle(req: Request) {
      if (
        req.method !== "POST" || new URL(req.url).pathname !== "/hooks/github"
      ) return await listener.handle(req);
      let status = 503;
      try {
        const response = await listener.handle(req);
        status = response.status;
        return response;
      } finally {
        record.response(status);
      }
    },
  };
}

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
