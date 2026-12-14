import type { Job, Queue } from "./queue.ts";
import { startVerified } from "./github_scheduling.ts";
import {
  key,
  type Limits,
  type Sandbox,
  StartUnconfirmed,
  Worker,
} from "./worker.ts";

export type Tick = {
  quotaAvailable: boolean;
  sample?: { generation: string; usage: Limits; network?: boolean };
  restored?: { issue: number; attempt: number; changeId: string };
};

const quotaHold = {
  hold: "quota",
  reason: "contract quota exhausted",
} as const;

// A single local observation. Reuse this worker for ACP and control commands.
export class Supervisor {
  readonly worker: Worker;
  constructor(private q: Queue, host: Sandbox) {
    this.worker = new Worker(q, host);
  }

  recoverPending() {
    this.worker.refreshLifetime();
    const current = this.q.list().find((j) => j.stage === "working");
    if (
      current && (this.q.mode() === "emergency" || this.q.stopPlan(current))
    ) {
      return this.worker.recover(key(current)) ? "stopped" : "stopping";
    }
    if (this.q.mode() === "emergency") return "emergency";
  }

  private evaluate({ quotaAvailable, sample, restored }: Tick) {
    const current = this.q.list().find((j) => j.stage === "working");
    const mode = this.q.mode();
    if (current) {
      // Recovery has priority even when paused, out of quota or missing metrics.
      if (mode === "emergency" || this.q.stopPlan(current)) {
        return this.worker.recover(key(current)) ? "stopped" : "stopping";
      }
      const generation = key(current);
      if (!this.worker.owns(generation)) return "unconfirmed";
      const permitted = sample?.generation === generation
        ? this.worker.permits(sample.usage, sample.network)
        : true;
      if (permitted !== true) {
        const stopped = this.worker.stop(
          current,
          current.checkpoint ?? generation,
          {
            stage: "blocked",
            reason: sample?.network
              ? "network not permitted"
              : permitted === false
              ? "resource limit exceeded"
              : "resource policy unconfirmed",
          },
        );
        return stopped ? "stopped" : "stopping";
      }
      if (quotaAvailable !== true) {
        const stopped = this.worker.stop(
          current,
          current.checkpoint ?? generation,
          {
            stage: "blocked",
            ...quotaHold,
          },
        );
        return stopped ? "stopped" : "stopping";
      }
      if (!restored) return "working";
    } else if (this.worker.inventory().state !== "idle") return "unconfirmed";
    if (mode !== "running") {
      return mode === "emergency" ? "emergency" : "paused";
    }
    if (quotaAvailable !== true) return "quota";
    if (restored) {
      const { issue, attempt, changeId } = restored;
      if (!changeId.trim()) return "ignored";
      // A restoration only requeues. A later tick applies normal scheduling priority.
      const resumed = this.q.resume(
        issue,
        changeId,
        "contract quota restored",
        "blocked",
        { attempt, ...quotaHold },
      );
      return resumed ? "resumed" : "ignored";
    }
    return "ready";
  }
  async tickVerified(
    observation: Tick,
    options: Parameters<typeof startVerified>[2] & {
      onStarted?: (job: Readonly<Job>, queue: Queue) => void;
    },
  ) {
    if (options.signal.aborted) return "aborted";
    const state = this.evaluate(observation);
    if (state !== "ready") return state;
    const started = await startVerified(this.q, this.worker, options);
    if (started.state === "started") {
      options.onStarted?.(Object.freeze(started.job), this.q);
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
