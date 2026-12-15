import { preserveHold, quotaHold } from "./stop_policy.ts";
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
type Unknown = { state: "unknown" };
export type Inventory =
  | { state: "idle"; ready?: boolean }
  | { state: "active"; generation: string }
  | (Unknown & {
    denial?: {
      generation: string;
      reason:
        | "network"
        | "resource"
        | "clock"
        | "legacy"
        | "profile"
        | "measurement";
    };
  });
export type StartReceipt = { state: "started"; generation: string } | Unknown;
export type ResourceSample = {
  generation: string;
  usage: Limits;
  network?: boolean;
};
export type OwnerFence = { state: "fenced"; generation: string } | Unknown;
export type Retirement =
  | {
    state: "retired";
    generation: string;
    outcome: "exited" | "never-started";
    resourcesDeleted: true;
    startFenced: true;
  }
  | Unknown;

// A trusted manager binds all actions to an immutable generation. Its fences
// and retirement receipts must survive restarts. An empty inventory by itself
// proves neither deletion nor the absence of an outstanding create request.
export interface Sandbox {
  readonly lineage?: string;
  readonly untrackedWorkspace?: boolean;
  inventory(): Inventory;
  readonly limits?: Readonly<Limits>;
  // Physical presence can outlive permission to run. Read this only in
  // cancellation and recovery, never to authorize a session.
  cleanupInventory?(id: string): Inventory;
  // Managed workspaces supply their own fresh measurement; synthetic hosts
  // may instead rely on observations supplied by the fixture.
  sample?(id: string): ResourceSample & { network: boolean };
  // Atomically reject overlapping or already fenced generations.
  start(id: string, limits: Limits): StartReceipt;
  // Only fence a confirmed lost owner, never a healthy or unknown one.
  fenceOrphan(id: string): OwnerFence;
  // Idempotently retire only this generation, including pending starts.
  retire(id: string): Retirement;
  permits(usage: Limits, network?: boolean): boolean;
}
export class MockGVisor implements Sandbox {
  active?: { id: string; limits: Limits; files: Map<string, string> };
  confirm = true;
  private destroyed = new Set<string>();
  private absent = new Set<string>();
  private lost = new Set<string>();
  inventory(): Inventory {
    return this.active
      ? { state: "active", generation: this.active.id }
      : { state: "idle" };
  }
  start(id: string, limits: Limits): StartReceipt {
    if (
      this.active || this.destroyed.has(id) || this.absent.has(id) ||
      this.lost.has(id) ||
      Object.values(limits).some((n) => !Number.isFinite(n) || n <= 0)
    ) throw Error("Workspace unavailable");
    this.active = { id, limits: { ...limits }, files: new Map() };
    return { state: "started", generation: id };
  }
  // Synthetic manager evidence, independent of the worker's view of SQLite.
  loseOwner(id: string) {
    this.lost.add(id);
  }
  confirmNeverStarted(id: string) {
    if (this.active || this.destroyed.has(id)) throw Error("Conflicting start");
    this.absent.add(id);
  }
  fenceOrphan(id: string): OwnerFence {
    return this.lost.has(id)
      ? { state: "fenced", generation: id }
      : { state: "unknown" };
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
  retire(id: string): Retirement {
    const absent = this.absent.has(id);
    if (absent ? !this.confirm : !this.destroy(id)) return { state: "unknown" };
    return {
      state: "retired",
      generation: id,
      outcome: absent ? "never-started" : "exited",
      resourcesDeleted: true,
      startFenced: true,
    };
  }
}

type Next = Parameters<Queue["release"]>[2];
// A timeout or a broken manager connection carries no success evidence.
function observe<T>(read: () => T): T | Unknown {
  try {
    return read() ?? { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

export class StartUnconfirmed extends Error {}

function requireActive(q: Queue, job: Job) {
  const j = q.get(job.issue);
  if (
    j?.stage !== "working" || j.attempt !== job.attempt ||
    q.mode() === "emergency" || q.stopPlan(job)
  ) throw Error("Inactive claim");
}

export class Worker {
  private owner?: {
    issue: number;
    generation: string;
    end: AbortController;
    pendingHold?: { ref?: string; next: Next };
    expiresAt: number;
    limits: Readonly<Limits>;
  };
  private observed?: string;
  constructor(private q: Queue, private host: Sandbox) {}
  get untrackedWorkspace() {
    return this.host.untrackedWorkspace === true;
  }
  cancelHandoff(generation: string) {
    const owner = this.owner;
    if (owner?.generation !== generation) return false;
    owner.pendingHold ??= {
      next: { stage: "blocked", reason: "role handoff unconfirmed" },
    };
    owner.end.abort();
    return true;
  }
  hasPendingHold(generation: string) {
    return this.owner?.generation === generation && !!this.owner.pendingHold;
  }
  ownedLimits(generation: string) {
    return this.owner?.generation === generation &&
        !this.owner.end.signal.aborted
      ? this.owner.limits
      : undefined;
  }
  deadlineExceeded(generation: string) {
    const owner = this.owner;
    return !!owner && owner.generation === generation &&
      !owner.end.signal.aborted && performance.now() >= owner.expiresAt;
  }
  remainingMs(generation: string) {
    const owner = this.owner;
    if (!owner || owner.generation !== generation || owner.end.signal.aborted) {
      return 0;
    }
    return Math.max(0, Math.floor(owner.expiresAt - performance.now()));
  }
  private recordStart(generation: string) {
    if (
      typeof generation === "string" && generation !== this.observed &&
      this.q.recordWorkspaceStart(generation)
    ) this.observed = generation;
  }
  inventory(): Inventory {
    if (!this.q.managerMatches(this.host.lineage, true)) {
      return { state: "unknown" } as const;
    }
    const inventory = observe(() => this.host.inventory());
    if (inventory.state === "active") this.recordStart(inventory.generation);
    if (inventory.state === "idle" && inventory.ready === false) {
      return { state: "unknown" } as const;
    }
    return inventory;
  }
  permits(usage: Limits, network?: boolean) {
    return observe(() => this.host.permits(usage, network));
  }
  resourceFailure(generation: string, observation?: ResourceSample) {
    const assess = (sample: ResourceSample) => {
      const permitted = this.permits(sample.usage, sample.network);
      if (permitted !== false) {
        return permitted === true ? undefined : "resource policy unconfirmed";
      }
      return sample.network
        ? "network not permitted"
        : "resource limit exceeded";
    };
    if (observation?.generation === generation) {
      const reason = assess(observation);
      if (reason) return reason;
    }
    if (this.host.sample) {
      const measured = observe(() => this.host.sample!(generation));
      if (
        !("generation" in measured) || measured.generation !== generation ||
        typeof measured.network !== "boolean"
      ) return "resource policy unconfirmed";
      return assess(measured);
    }
  }
  private active(generation: string) {
    const inventory = this.inventory();
    return inventory.state === "active" && inventory.generation === generation;
  }
  ownershipFailure(generation: string) {
    if (this.deadlineExceeded(generation)) return "workspace deadline exceeded";
    // Inventory is also durable evidence of a start for non-owning observers.
    const inventory = this.inventory();
    // The manager exchange itself may have crossed the local deadline.
    if (this.deadlineExceeded(generation)) return "workspace deadline exceeded";
    if (
      inventory.state === "active" && inventory.generation === generation &&
      this.owner?.generation === generation && !this.owner.end.signal.aborted
    ) return;
    if (
      inventory.state === "unknown" &&
      inventory.denial?.generation === generation
    ) {
      switch (inventory.denial.reason) {
        case "profile":
          return "workspace profile changed";
        case "network":
          return "network not permitted";
        case "resource":
          return "resource limit exceeded";
        default:
          return "resource policy unconfirmed";
      }
    }
    return "workspace ownership unconfirmed";
  }
  owns(generation: string) {
    return this.ownershipFailure(generation) === undefined;
  }
  // Include time spent outside ACP (driver setup, evidence reads, etc.).
  // A stale caller can never subscribe to the next generation's lifetime.
  lifetime(generation: string) {
    return this.owner?.generation === generation
      ? this.owner.end.signal
      : AbortSignal.abort();
  }
  // A peer may have completed retirement between monitor ticks. Never
  // mistake an absent or unconfirmed host inventory for this DB transition.
  refreshLifetime() {
    const owner = this.owner;
    if (!owner || owner.end.signal.aborted) return;
    const current = this.q.get(owner.issue);
    if (current?.stage !== "working" || key(current) !== owner.generation) {
      owner.end.abort();
      if (this.owner === owner) this.owner = undefined;
    }
  }
  start(
    expected?: Parameters<Queue["claim"]>[0],
    admission?: Parameters<Queue["claim"]>[2] & { ready: () => boolean },
  ) {
    if (this.inventory().state !== "idle") return null;
    if (admission && (!admission.ready() || admission.signal.aborted)) {
      return null;
    }
    const j = this.q.claim(expected, this.host.lineage, admission);
    if (!j) return null;
    const id = key(j);
    // One monotonic budget includes host startup, preparation and every role.
    // The manager also enforces its own physical limit if this process stalls.
    const began = performance.now();
    let expiresAt = began;
    let profile: Readonly<Limits> | undefined;
    const receipt = observe(() => {
      const limits = { ...this.host.limits ?? defaults };
      profile = Object.freeze({ ...limits });
      expiresAt = began + Math.min(limits.seconds, defaults.seconds) * 1000;
      if (!(expiresAt > began)) throw Error("Invalid workspace deadline");
      // A committed claim can outlive permission while SQLite commits or
      // the manager profile is loaded. Never dispatch an obsolete creation.
      requireActive(this.q, j);
      if (
        admission?.contractGate &&
        !admission.contractGate.validFor(this.q.contracts)
      ) {
        this.q.prepareStop(j, j.checkpoint ?? id, {
          stage: "blocked",
          ...quotaHold,
        });
        return { state: "unknown" } as const;
      }
      admission?.signal.throwIfAborted();
      return this.host.start(id, limits);
    });
    const acknowledged = receipt.state === "started" &&
      receipt.generation === id;
    if (acknowledged) this.recordStart(id);
    // Either source proves a start. Using the workspace requires both.
    const started = this.active(id) && acknowledged;
    const failure = started
      ? this.resourceFailure(id)
      : "workspace start unconfirmed";
    const current = this.q.get(j.issue);
    if (
      current?.stage === "working" && current.attempt === j.attempt &&
      !this.stopPlan(j)
    ) {
      if (this.q.mode() === "emergency") this.prepareInterrupt(j);
      else if (profile && !failure && performance.now() < expiresAt) {
        this.owner?.end.abort();
        this.owner = {
          issue: j.issue,
          generation: id,
          limits: profile,
          expiresAt,
          end: new AbortController(),
        };
        return j;
      } else {
        // Do not open ACP or try another generation on a lost start reply.
        this.q.prepareStop(j, j.checkpoint ?? id, {
          stage: "blocked",
          reason: failure ?? "workspace deadline exceeded",
        });
      }
    }
    throw new StartUnconfirmed("Workspace start unconfirmed");
  }
  private checkQuota(job: Job, available: boolean) {
    requireActive(this.q, job);
    if (!this.owns(key(job))) throw Error("Unconfirmed workspace owner");
    if (available) return true;
    this.stop(job, job.checkpoint ?? key(job), {
      stage: "blocked",
      ...quotaHold,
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
    checkGrant?: () => void,
  ) {
    signal.throwIfAborted();
    if (!this.checkQuota(job, quotaAvailable)) return null;
    if (!cwd.startsWith("/")) {
      throw Error("Absolute working directory required");
    }
    const combined = AbortSignal.any([signal, this.lifetime(key(job))]);
    combined.throwIfAborted();
    const stopped = Promise.withResolvers<null>();
    const abort = () => stopped.resolve(null);
    combined.addEventListener("abort", abort, { once: true });
    try {
      // Retirement evidence, not the transport's stop reply, owns the slot.
      const result = await Promise.race([
        runACP(
          this.q,
          job,
          role,
          open(),
          cwd,
          task,
          combined,
          checkGrant ? { checkGrant } : undefined,
        ),
        stopped.promise,
      ]);
      combined.throwIfAborted();
      return result;
    } finally {
      combined.removeEventListener("abort", abort);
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
  // A missing plan allows normal operation. An unreadable one does not.
  // Abort only our own generation; retain the slot and the original record.
  stopPlan(job: Job) {
    try {
      return this.q.stopPlan(job);
    } catch (error) {
      if (this.owner?.generation === key(job)) this.owner.end.abort();
      throw error;
    }
  }
  stop(j: Job, ref: string, next: Next) {
    if (this.owner?.generation !== key(j)) {
      throw Error("Unconfirmed workspace owner");
    }
    if (this.owner.pendingHold) throw Error("Workspace hold pending");
    try {
      this.q.prepareStop(j, ref, next);
    } catch (error) {
      // A subsequent positive reading must not undo a failed hold. Keep
      // only a local stop intent, never replay a QA or reporting transition.
      if (next.stage === "blocked" && this.owner?.generation === key(j)) {
        this.owner.pendingHold ??= { ref, next: { ...next } };
        this.owner.end.abort();
      }
      throw error;
    }
    return this.recover(key(j));
  }
  // Explicit recovery after a crash before prepareStop. Restarting the
  // supervisor alone does not transfer ownership or authorize termination.
  reconcileOrphan(generation: string) {
    const j = this.q.workingJob();
    if (!j || key(j) !== generation) return false;
    if (this.stopPlan(j) || this.q.mode() === "emergency") {
      return this.recover(generation);
    }
    if (!this.matchesInventory(generation)) return false;
    const fence = observe(() => this.host.fenceOrphan(generation));
    if (fence.state !== "fenced" || fence.generation !== generation) {
      return false;
    }
    const current = this.q.get(j.issue);
    if (current?.stage !== "working" || key(current) !== generation) {
      return false;
    }
    if (!this.stopPlan(j) && this.q.mode() !== "emergency") {
      this.q.prepareStop(j, current.checkpoint ?? generation, {
        stage: "blocked",
        reason: "workspace owner lost",
      });
    }
    return this.recover(generation);
  }
  private matchesInventory(generation: string) {
    const lineage = this.host.lineage;
    if (
      lineage === undefined
        ? !this.q.managerMatches(undefined)
        : !this.q.currentManagedClaim(lineage, generation)
    ) return false;
    const inventory = this.host.cleanupInventory
      ? observe(() => this.host.cleanupInventory!(generation))
      : this.inventory();
    if (inventory.state === "active") this.recordStart(inventory.generation);
    return (inventory.state === "idle" ||
      (inventory.state === "active" && inventory.generation === generation)) &&
      (lineage === undefined ||
        this.q.currentManagedClaim(lineage, generation));
  }
  recover(expected?: string) {
    const j = this.q.workingJob();
    if (!j || (expected !== undefined && key(j) !== expected)) return false;
    const generation = key(j);
    let plan = this.stopPlan(j);
    const pending = this.owner?.generation === generation
      ? this.owner.pendingHold
      : undefined;
    if (!plan && pending) {
      this.q.prepareStop(
        j,
        pending.ref ?? j.checkpoint ?? generation,
        pending.next,
        "if-absent",
      );
      plan = this.stopPlan(j);
    }
    // A restart can separate the durable emergency flag from the stop request.
    if (
      this.q.mode() === "emergency" &&
      !preserveHold(plan?.next)
    ) {
      this.prepareInterrupt(j);
      plan = this.stopPlan(j);
    }
    if (!plan) return false;
    if (this.owner?.generation === generation) this.owner.end.abort();
    if (!this.matchesInventory(generation)) {
      return this.q.noteRetirementWait(j, plan, "inventory");
    }
    // Snapshot the receipt before inventory can reuse its response buffer.
    const proof = observe(() => ({ ...this.host.retire(generation) }));
    if (
      proof.state === "retired" && proof.generation === generation &&
      proof.outcome === "exited"
    ) this.recordStart(generation);
    if (
      proof.state !== "retired" || proof.generation !== generation ||
      (proof.outcome !== "exited" && proof.outcome !== "never-started") ||
      proof.startFenced !== true || proof.resourcesDeleted !== true
    ) return this.q.noteRetirementWait(j, plan, "receipt");
    if (this.inventory().state !== "idle") {
      return this.q.noteRetirementWait(j, plan, "empty");
    }
    if (
      JSON.stringify(this.stopPlan(j)) !== JSON.stringify(plan) ||
      (this.q.mode() === "emergency" && !preserveHold(plan.next))
    ) return false;
    if (
      this.q.release(
        j,
        plan.ref,
        plan.next,
        proof.outcome,
        this.host.lineage,
      ) === false
    ) {
      return this.q.noteRetirementWait(j, plan, "release");
    }
    if (this.owner?.generation === generation) this.owner = undefined;
    return true;
  }
  interrupt(expected?: string) {
    const j = this.q.workingJob();
    if (expected !== undefined && (!j || key(j) !== expected)) return false;
    if (!j) return true;
    this.prepareInterrupt(j);
    return this.recover(key(j));
  }
  private prepareInterrupt(j: Job) {
    const plan = this.stopPlan(j);
    if (preserveHold(plan?.next)) return;
    this.q.prepareStop(j, plan?.ref ?? j.checkpoint ?? key(j), {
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
  const prior = q.sessionPointer(job.issue, role);
  if (
    prior && q.canLoadSession(job.issue, role, prior.session) &&
    acp.resume(prior.session)
  ) {
    requireActive(q, job);
    if (prior.attempt !== job.attempt) {
      q.saveSession(job, role, prior.session, prior.ref, false, {
        kind: "load",
        prior,
      });
    }
    if (q.sessionPointer(job.issue, role)?.session !== prior.session) {
      throw Error("Session changed");
    }
    return prior.session;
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
  q.saveSession(job, role, id, ref, false, { kind: "new", prior });
  return id;
}
