import { within } from "./workspace_manager.ts";
import { quotaHold } from "./stop_policy.ts";
import { type ContractPolicy } from "./contract_quota.ts";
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
  contract: ContractPolicy;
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
  // Invalid runtime configuration must not disable recovery of an old worker.
  const contract = (() => {
    try {
      return supervisor.contractQuota(options.contract);
    } catch {
      return null;
    }
  })();
  const localQuota = () => {
    try {
      return options.quotaAvailable() === true;
    } catch {
      return false;
    }
  };
  const quota = () => localQuota() && contract?.available() === true;
  let refreshDeadline: (() => void) | undefined;
  async function drive(job: Readonly<Job>, q: Queue, readyAt: number) {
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
        worker.stop(job, q.get(job.issue)?.checkpoint ?? generation, {
          stage: "blocked",
          reason,
          hold: type,
        });
      }
    }
    let expiry: ReturnType<typeof setTimeout> | undefined;
    function enforceExpiry() {
      clearTimeout(expiry);
      if (!contract || lifetime.aborted) return;
      try {
        const ms = localQuota() ? contract.remainingMs() : 0;
        if (ms > 0) {
          expiry = setTimeout(enforceExpiry, Math.min(250, Math.ceil(ms)));
        } else hold(quotaHold.reason, quotaHold.hold);
      } catch {
        timeout.abort();
        console.warn("Quota stop unconfirmed");
      }
    }
    const stopped = Promise.withResolvers<null>();
    const cancel = () => stopped.resolve(null);
    lifetime.addEventListener("abort", cancel, { once: true });
    // Include the synchronous local checks before the role callback.
    const expiresAt = Math.min(
      readyAt + preparationMs,
      performance.now() + worker.remainingMs(generation),
    );
    const budget = Math.max(0, expiresAt - performance.now());
    // A synchronous provider can return a resolved promise after the
    // deadline, before the timer gets a chance to run.
    function checkPreparation() {
      if (performance.now() >= expiresAt) timeout.abort();
      lifetime.throwIfAborted();
    }
    const timer = setTimeout(() => timeout.abort(), budget);
    try {
      if (!current()) return;
      if (!budget) return hold("role preparation timed out", "interrupted");
      checkPreparation();
      const available = quota();
      checkPreparation();
      if (!current()) return;
      if (!available) return hold(quotaHold.reason, quotaHold.hold);
      refreshDeadline = enforceExpiry;
      enforceExpiry();
      checkPreparation();
      const config = await Promise.race([
        options.prepare(job, lifetime),
        stopped.promise,
      ]);
      checkPreparation();
      const confirmed = config && current() && worker.owns(generation);
      checkPreparation();
      if (!config || !confirmed) {
        return hold("role preparation unconfirmed");
      }
      const remaining = worker.remainingMs(generation);
      if (remaining <= 0) {
        return hold("role preparation timed out", "interrupted");
      }
      const driver: RoleDriver = {
        cwd: config.cwd,
        report: config.report,
        checkpoint: config.checkpoint,
        handoff: config.handoff,
        reuse: config.reuse,
        actors: config.actors,
        signal: lifetime,
        timeoutMs: Math.min(remaining, config.timeoutMs ?? remaining),
        quotaAvailable: (a) => config.quotaAvailable(a) === true && quota(),
        open: (a) => config.open(a),
        inspect: (r, s) => config.inspect(r, s),
      };
      checkPreparation();
      clearTimeout(timer);
      const outcome = await runRoleFlow(q, worker, job, driver);
      if (outcome === "inactive") hold("role execution unconfirmed");
    } catch {
      if (timeout.signal.aborted) {
        hold("role preparation timed out", "interrupted");
      } else if (lifetime.aborted) hold("role flow cancelled", "interrupted");
      else hold("role preparation unconfirmed");
    } finally {
      clearTimeout(timer);
      if (refreshDeadline === enforceExpiry) refreshDeadline = undefined;
      clearTimeout(expiry);
      lifetime.removeEventListener("abort", cancel);
      // An emergency disables active() before the periodic recovery pass.
      // If the monitor exits too, finish only this generation's durable stop.
      if (!owner.aborted && (q.mode() === "emergency" || q.stopPlan(job))) {
        worker.recover(generation);
      }
    }
  }
  try {
    await monitorVerified(supervisor, {
      ...options,
      quotaAvailable: quota,
      contractGate: contract ?? undefined,
      async observe(s) {
        const owner = refreshDeadline;
        const observation = options.observe(s);
        const refreshing = contract?.refresh(s).then(() => {
          if (!s.aborted && owner && owner === refreshDeadline) owner();
        });
        const result = await observation;
        s.throwIfAborted();
        // Providers may reuse mutable buffers for later generations.
        const tick = structuredClone(result);
        // A denial is sufficient to stop. Only permission needs agreement
        // from both sources. The supervisor still verifies the generation,
        // enforces its resource policy and prioritizes a durable stop.
        const sample = tick.sample;
        const limits = sample && worker.ownedLimits(sample.generation);
        if (
          tick.quotaAvailable !== true ||
          (limits && sample &&
            !within(sample.usage, limits, sample.network ?? false)) ||
          (owner && owner === refreshDeadline && !localQuota())
        ) {
          return { ...tick, quotaAvailable: false };
        }
        await refreshing;
        return {
          ...tick,
          quotaAvailable: tick.quotaAvailable === true && quota(),
        };
      },
      // Never await ACP or evidence on the monitor's observation path.
      onStarted(job, queue, readyAt) {
        const task = drive(job, queue, readyAt).catch(() => {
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
