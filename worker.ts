import type { Job, Queue } from "./queue.ts";
import { runACP, type Transport } from "./acp.ts";

export type Limits = {
  cpu: number;
  memoryMiB: number;
  diskMiB: number;
  seconds: number;
};
export const defaults: Limits = {
  cpu: 2,
  memoryMiB: 4096,
  diskMiB: 8192,
  seconds: 1800,
};
export const key = (j: Job) => j.issue + "/" + j.attempt;
export interface Sandbox {
  start(id: string, limits: Limits): void;
  // Must confirm both exit and deletion for this generation, even after a restart.
  destroy(id: string): boolean;
}
export class MockGVisor implements Sandbox {
  active?: { id: string; limits: Limits; files: Map<string, string> };
  confirm = true;
  private destroyed = new Set<string>();
  start(id: string, limits: Limits) {
    if (
      this.active || this.destroyed.has(id) ||
      Object.values(limits).some((n) => !Number.isFinite(n) || n <= 0)
    ) throw Error("Workspace unavailable");
    this.active = { id, limits: { ...limits }, files: new Map() };
  }
  permits(usage: Limits, network = false) {
    const a = this.active;
    return !!a && !network &&
      (Object.keys(defaults) as (keyof Limits)[]).every((k) =>
        usage[k] >= 0 && usage[k] <= a.limits[k]
      );
  }
  destroy(id: string) {
    if (this.destroyed.has(id)) return true;
    if (!this.confirm || this.active?.id !== id) return false;
    this.destroyed.add(id);
    this.active = undefined;
    return true;
  }
}

type Next = Parameters<Queue["release"]>[2];
function requireActive(q: Queue, job: Job) {
  const j = q.get(job.issue);
  if (
    j?.stage !== "working" || j.attempt !== job.attempt ||
    q.mode() === "emergency" || q.stopPlan(job)
  ) throw Error("Inactive claim");
}

export class Worker {
  private connections = new Map<AbortController, string>();
  constructor(private q: Queue, private host: Sandbox) {}
  start() {
    const j = this.q.claim();
    if (!j) return null;
    // On an ambiguous start failure retain the slot for reconciliation.
    this.host.start(key(j), defaults);
    return j;
  }
  private checkQuota(job: Job, available: boolean) {
    requireActive(this.q, job);
    if (available) return true;
    this.stop(job, job.checkpoint ?? key(job), {
      stage: "blocked",
      hold: "quota",
      reason: "contract quota exhausted",
    });
    return false;
  }
  async runACP(
    job: Job,
    role: Role,
    open: () => Transport,
    cwd: string,
    task: Parameters<typeof runACP>[5],
    signal: AbortSignal,
    quotaAvailable: boolean,
  ) {
    signal.throwIfAborted();
    if (!this.checkQuota(job, quotaAvailable)) return null;
    if (!cwd.startsWith("/")) {
      throw Error("Absolute working directory required");
    }
    const cancel = new AbortController();
    this.connections.set(cancel, key(job));
    const abort = () => cancel.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await runACP(this.q, job, role, open(), cwd, task, cancel.signal);
    } finally {
      signal.removeEventListener("abort", abort);
      this.connections.delete(cancel);
    }
  }
  runSession(
    job: Job,
    role: Role,
    acp: ACP,
    input: Parameters<typeof connect>[4],
    quotaAvailable: boolean,
  ) {
    if (!this.checkQuota(job, quotaAvailable)) return null;
    return connect(this.q, job, role, acp, input);
  }
  stop(j: Job, ref: string, next: Next) {
    this.q.prepareStop(j, ref, next);
    return this.recover();
  }
  recover() {
    const j = this.q.list().find((j) => j.stage === "working");
    if (!j) return false;
    let plan = this.q.stopPlan(j);
    // A restart can separate the durable emergency flag from the stop request.
    if (
      this.q.mode() === "emergency" &&
      !(plan?.next.stage === "blocked" && plan.next.hold === "interrupted")
    ) {
      this.prepareInterrupt(j);
      plan = this.q.stopPlan(j);
    }
    if (!plan) return false;
    // Ask all local transports for this generation to stop without awaiting ACP.
    for (const [cancel, id] of this.connections) {
      if (id === key(j)) cancel.abort();
    }
    if (!this.host.destroy(key(j))) return false;
    this.q.release(j, plan.ref, plan.next);
    return true;
  }
  interrupt() {
    const j = this.q.list().find((j) => j.stage === "working");
    if (!j) return true;
    this.prepareInterrupt(j);
    return this.recover();
  }
  private prepareInterrupt(j: Job) {
    this.q.prepareStop(j, this.q.stopPlan(j)?.ref ?? j.checkpoint ?? key(j), {
      stage: "blocked",
      hold: "interrupted",
      reason: "emergency",
    });
  }
}

type Role = Parameters<Queue["saveSession"]>[1];
export interface ACP {
  resume(id: string): boolean;
  create(role: Role, context: Record<string, string>): string;
}
export function connect(
  q: Queue,
  job: Job,
  role: Role,
  acp: ACP,
  input: { report: string; criteria: string; diff: string; evidence: string },
) {
  requireActive(q, job);
  const prior = q.sessions().find((s) =>
    s.issue === job.issue && s.role === role
  );
  if (prior && acp.resume(String(prior.session))) {
    requireActive(q, job);
    if (prior.attempt !== job.attempt) {
      q.saveSession(job, role, String(prior.session), String(prior.ref));
    }
    return String(prior.session);
  }
  requireActive(q, job);
  const ref = String(prior?.ref ?? job.checkpoint ?? key(job));
  const { report, criteria, diff, evidence } = input;
  const context: Record<string, string> = { report, ref };
  if (role !== "triage") context.criteria = criteria;
  if (role === "verify" || role === "review") {
    Object.assign(context, { diff, evidence });
  }
  const id = acp.create(role, context);
  q.saveSession(job, role, id, ref);
  return id;
}
