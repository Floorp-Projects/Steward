import { quotaHold } from "./stop_policy.ts";
import { type ContractPolicy, ContractQuota } from "./contract_quota.ts";
import type { Job, Queue } from "./queue.ts";
import { confirmStart, startVerified } from "./github_scheduling.ts";
import {
  key,
  type ResourceSample,
  type Sandbox,
  StartUnconfirmed,
  Worker,
} from "./worker.ts";

export type Tick = {
  quotaAvailable: boolean;
  sample?: ResourceSample;
  restored?: { issue: number; attempt: number; changeId: string };
};

type ObservationContext = { generation?: string; modeRevision: number };

// A single local observation. Reuse this worker for ACP and control commands.
export class Supervisor {
  readonly worker: Worker;
  constructor(private q: Queue, host: Sandbox) {
    this.worker = new Worker(q, host);
  }

  private pending(current: Job) {
    if (this.q.mode() === "emergency" || this.worker.stopPlan(current)) {
      return this.worker.recover(key(current)) ? "stopped" : "stopping";
    }
    // A suspended observation must not extend this process's own lease.
    // Passive supervisors have no local deadline for another owner's job.
    const generation = key(current);
    const failed = this.worker.handoffFailed(generation);
    if (failed || this.worker.deadlineExceeded(generation)) {
      return this.worker.stop(current, current.checkpoint ?? generation, {
          stage: "blocked",
          reason: failed
            ? "role handoff unconfirmed"
            : "workspace deadline exceeded",
        })
        ? "stopped"
        : "stopping";
    }
  }

  private failHandoff(generation: string) {
    // Cancel before touching storage. Retry on the next observation if the
    // durable stop could not be written, without replacing an existing plan.
    if (!this.worker.cancelHandoff(generation)) return "stale";
    try {
      const current = this.q.workingJob();
      if (!current || key(current) !== generation) return "stale";
      return this.pending(current) ?? "stopping";
    } catch {
      console.warn("Role supervision unavailable");
      return "stopping";
    }
  }
  recoverPending() {
    this.worker.refreshLifetime();
    const current = this.q.workingJob();
    if (current) return this.pending(current);
    if (this.q.mode() === "emergency") return "emergency";
  }

  watch(intervalMs: number) {
    return this.q.observations.watch("worker", intervalMs);
  }
  contractQuota(policy: ContractPolicy) {
    return new ContractQuota(policy, this.q.contracts);
  }
  observationContext(): ObservationContext {
    return this.q.readView(() => {
      const active = this.q.workingJob();
      return {
        generation: active && key(active),
        modeRevision: this.q.modeRevision(),
      };
    });
  }
  private afterCheck(issue: number, generation: string) {
    const latest = this.q.get(issue);
    if (latest?.stage !== "working" || key(latest) !== generation) {
      this.worker.refreshLifetime();
      return "unconfirmed" as const;
    }
    return this.pending(latest) ?? latest;
  }
  private evaluate(
    { quotaAvailable, sample, restored }: Tick,
    context?: ObservationContext,
    recheck?: () => boolean,
    gate?: ContractQuota,
  ) {
    const current = this.q.workingJob();
    if (context && context.generation !== (current && key(current))) {
      return this.recoverPending() ?? "stale";
    }
    // Mode changes cannot authorize a start or a quota restoration. Still
    // enforce adverse measurements against the same running generation.
    if (context && context.modeRevision !== this.q.modeRevision()) {
      if (!current) return this.recoverPending() ?? "stale";
      restored = undefined;
    }
    if (current) {
      // Recovery has priority even when paused, out of quota or missing metrics.
      const initial = this.pending(current);
      if (initial) return initial;
      const generation = key(current);
      const failure = this.worker.ownershipFailure(generation);
      const reason = failure ?? this.worker.resourceFailure(generation, sample);
      // Manager calls can take time. A concurrent stop or retirement takes
      // precedence over this reading, including a normal measurement.
      let latest = this.afterCheck(current.issue, generation);
      if (typeof latest === "string") return latest;
      // A passive observer cannot stop another owner's work. An active
      // owner losing confirmation must cancel locally and await cleanup.
      if (failure && this.worker.lifetime(generation).aborted) {
        return "unconfirmed";
      }
      if (reason) {
        const stopped = this.worker.stop(
          latest,
          latest.checkpoint ?? generation,
          { stage: "blocked", reason },
        );
        return stopped ? "stopped" : "stopping";
      }
      // A manager round trip can outlive the contract observation. Never
      // let a stale positive sample override a later denial, or apply the
      // callback's result to a different generation.
      if (quotaAvailable === true && recheck) {
        try {
          quotaAvailable = recheck() === true &&
            (!gate || gate.validFor(this.q.contracts) === true);
        } catch {
          quotaAvailable = false;
        }
        latest = this.afterCheck(current.issue, generation);
        if (typeof latest === "string") return latest;
      }
      if (quotaAvailable !== true) {
        const stopped = this.worker.stop(
          latest,
          latest.checkpoint ?? generation,
          {
            stage: "blocked",
            ...quotaHold,
          },
        );
        return stopped ? "stopped" : "stopping";
      }
      if (!restored) return "working";
    } else if (this.worker.inventory().state !== "idle") return "unconfirmed";
    const mode = this.q.mode();
    if (mode !== "running") {
      return mode === "emergency" ? "emergency" : "paused";
    }
    if (quotaAvailable !== true) return "quota";
    if (restored) {
      try {
        if (!current && recheck && recheck() !== true) return "quota";
      } catch {
        return "quota";
      }
      const { issue, attempt, changeId } = restored;
      if (!changeId.trim()) return "ignored";
      if (
        this.q.confirmInterruptedQuota(
          issue,
          attempt,
          changeId,
          context?.modeRevision,
          gate,
        )
      ) return "quota-confirmed";
      // A restoration only requeues. A later tick applies normal scheduling priority.
      const resumed = this.q.resume(
        issue,
        changeId,
        "contract quota restored",
        "blocked",
        { attempt, ...quotaHold, gate, modeRevision: context?.modeRevision },
      );
      return resumed ? "resumed" : "ignored";
    }
    return "ready";
  }
  async tickVerified(
    observation: Tick,
    options: Parameters<typeof startVerified>[2] & {
      context?: ObservationContext;
      onStarted?: (
        job: Readonly<Job>,
        queue: Queue,
        readyAt: number,
      ) => void | Promise<void>;
    },
  ) {
    if (options.signal.aborted) return "aborted";
    const state = this.evaluate(
      observation,
      options.context ?? this.observationContext(),
      () =>
        !options.signal.aborted && options.quotaAvailable() === true &&
        !options.signal.aborted,
      options.contractGate,
    );
    if (state !== "ready") return state;
    const started = await startVerified(this.q, this.worker, options);
    if (started.state === "started") {
      if (!confirmStart(this.q, this.worker, started.job, options)) {
        return "stopping";
      }
      const generation = key(started.job);
      try {
        const task = options.onStarted?.(
          Object.freeze(started.job),
          this.q,
          started.readyAt,
        );
        if (task) {
          void Promise.resolve(task).catch(() => this.failHandoff(generation));
        }
      } catch {
        return this.failHandoff(generation);
      }
    }
    return started.state;
  }

  // Synchronous fixture driver only. Connected operation uses tickVerified.
  tick(observation: Tick) {
    const state = this.evaluate(observation);
    if (state !== "ready") return state;
    try {
      return this.worker.start() ? "started" : "idle";
    } catch (error) {
      if (error instanceof StartUnconfirmed) return "stopping";
      throw error;
    }
  }
}
