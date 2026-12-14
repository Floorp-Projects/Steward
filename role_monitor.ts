import { monitorVerified } from "./loop.ts";
import type { Job, Queue } from "./queue.ts";
import { type RoleDriver, runRoleFlow } from "./role_flow.ts";
import type { Supervisor } from "./supervisor.ts";
import { defaults, key } from "./worker.ts";

type Monitor = Parameters<typeof monitorVerified>;
type Options = Omit<Monitor[1], "onStarted"> & {
  prepare(
    job: Readonly<Job>,
    signal: AbortSignal,
  ): Promise<Omit<RoleDriver, "signal">>;
  preparationMs: number;
};

// Own only generations started by this service. The passive monitor retains
// its usual semantics. Closing this service also interrupts its active flow.
export async function monitorRoles(
  supervisor: Supervisor,
  options: Options,
  wait?: Monitor[2],
) {
  const { worker } = supervisor;
  const { preparationMs, signal } = options;
  if (
    !Number.isSafeInteger(preparationMs) || preparationMs <= 0 ||
    preparationMs > defaults.seconds * 1000
  ) throw new RangeError("Invalid preparation deadline");
  const shutdown = new AbortController();
  const active = new Set<Promise<void>>();
  const quota = () => {
    try {
      return options.quotaAvailable() === true;
    } catch {
      return false;
    }
  };
  async function drive(job: Readonly<Job>, q: Queue) {
    const generation = key(job), owner = worker.lifetime(generation);
    const timeout = new AbortController();
    const lifetime = AbortSignal.any([
      owner,
      shutdown.signal,
      signal,
      timeout.signal,
    ]);
    const current = () => !owner.aborted && q.roles.active(job);
    function hold(reason: string, type?: "interrupted" | "quota") {
      if (current()) {
        worker.stop(job, job.checkpoint ?? generation, {
          stage: "blocked",
          reason,
          hold: type,
        });
      }
    }
    const stopped = Promise.withResolvers<null>();
    const cancel = () => stopped.resolve(null);
    lifetime.addEventListener("abort", cancel, { once: true });
    const budget = Math.min(preparationMs, worker.remainingMs(generation));
    const timer = setTimeout(() => timeout.abort(), budget);
    try {
      if (!current()) return;
      if (!budget) return hold("role preparation timed out", "interrupted");
      lifetime.throwIfAborted();
      if (!quota()) return hold("contract quota exhausted", "quota");
      const config = await Promise.race([
        options.prepare(job, lifetime),
        stopped.promise,
      ]);
      clearTimeout(timer);
      lifetime.throwIfAborted();
      if (!config || !current() || !worker.owns(generation)) {
        return hold("role preparation unconfirmed");
      }
      const remaining = worker.remainingMs(generation);
      if (remaining <= 0) {
        return hold("role preparation timed out", "interrupted");
      }
      const outcome = await runRoleFlow(q, worker, job, {
        cwd: config.cwd,
        report: config.report,
        checkpoint: config.checkpoint,
        handoff: config.handoff,
        actors: config.actors,
        signal: lifetime,
        timeoutMs: Math.min(remaining, config.timeoutMs ?? remaining),
        quotaAvailable: (a) => quota() && config.quotaAvailable(a),
        open: (a) => config.open(a),
        inspect: (r, s) => config.inspect(r, s),
      });
      if (outcome === "inactive") hold("role execution unconfirmed");
    } catch {
      if (timeout.signal.aborted) {
        hold("role preparation timed out", "interrupted");
      } else if (lifetime.aborted) hold("role flow cancelled", "interrupted");
      else hold("role preparation unconfirmed");
    } finally {
      clearTimeout(timer);
      lifetime.removeEventListener("abort", cancel);
    }
  }
  try {
    await monitorVerified(supervisor, {
      ...options,
      async observe(s) {
        const tick = await options.observe(s);
        return {
          ...tick,
          quotaAvailable: tick.quotaAvailable === true && quota(),
        };
      },
      // Never await ACP or evidence on the monitor's observation path.
      onStarted(job, queue) {
        const task = drive(job, queue).catch(() => {
          // A database fault can prevent even a hold. Surface the failure
          // independently of the asynchronous reporting sink.
          console.warn("Role supervision unavailable");
        });
        active.add(task);
        void task.then(() => active.delete(task));
      },
    }, wait);
  } finally {
    shutdown.abort();
    await Promise.allSettled(active);
  }
}
