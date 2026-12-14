import type { Job, Queue } from "./queue.ts";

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
export class Worker {
  constructor(private q: Queue, private host: Sandbox) {}
  start() {
    const j = this.q.claim();
    if (!j) return null;
    // On an ambiguous start failure retain the slot for reconciliation.
    this.host.start(key(j), defaults);
    return j;
  }
  runSession(
    job: Job,
    role: Role,
    acp: ACP,
    input: Parameters<typeof connect>[4],
    quotaAvailable: boolean,
  ) {
    if (!quotaAvailable) {
      this.stop(job, job.checkpoint ?? key(job), {
        stage: "blocked",
        hold: "quota",
        reason: "contract quota exhausted",
      });
      return null;
    }
    return connect(this.q, job, role, acp, input);
  }
  stop(j: Job, ref: string, next: Next) {
    this.q.prepareStop(j, ref, next);
    return this.recover();
  }
  recover() {
    const j = this.q.list().find((j) => j.stage === "working");
    if (!j) return false;
    const plan = this.q.stopPlan(j);
    if (!plan || !this.host.destroy(key(j))) return false;
    this.q.release(j, plan.ref, plan.next);
    return true;
  }
  interrupt() {
    const j = this.q.list().find((j) => j.stage === "working");
    if (!j) return true;
    return this.stop(j, this.q.stopPlan(j)?.ref ?? j.checkpoint ?? key(j), {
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
  const j = q.get(job.issue);
  if (
    j?.stage !== "working" || j.attempt !== job.attempt ||
    q.mode() === "emergency" || q.stopPlan(job)
  ) throw Error("Inactive claim");
  const prior = q.sessions().find((s) =>
    s.issue === job.issue && s.role === role
  );
  if (prior && acp.resume(String(prior.session))) return String(prior.session);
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
