import { parseUniqueJson } from "./unique_json.ts";
import type {
  Inventory,
  Limits,
  OwnerFence,
  Retirement,
  Sandbox,
  StartReceipt,
} from "./worker.ts";
import {
  type Binding,
  measured,
  type Measurement,
  pin,
  sameLimits,
  sameProfile,
  validGeneration,
  within,
  type WorkspaceManager,
} from "./workspace_manager.ts";

// A private, authenticated, pre-bound manager channel. The implementation must
// enforce its own deadline, even if the other process is unresponsive. No
// executable, arbitrary command, paths or ambient credentials cross this API.
export type Exchange = (
  request: Uint8Array,
  deadline: number,
) => Uint8Array | undefined;
type Operation =
  | "inventory"
  | "cleanup"
  | "start"
  | "fence"
  | "retire"
  | "sample";
interface Request {
  version: 1;
  lineage: string;
  profile: Binding["profile"];
  nonce: string;
  issued: number;
  expires: number;
  operation: Operation;
  generation: string | null;
}
type Receipt =
  | Inventory
  | StartReceipt
  | OwnerFence
  | Retirement
  | ({ state: "sample" } & Measurement);
const unknown = { state: "unknown" } as const;
const size = 8192;
const timeout = 5000;

function encode(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length > size) throw Error("Oversize management frame");
  return bytes;
}
function decode(frame: Uint8Array) {
  if (!(frame instanceof Uint8Array) || !frame.length || frame.length > size) {
    throw Error("Invalid management frame");
  }
  return parseUniqueJson(frame);
}
function timely(request: Request, now: number) {
  return Number.isSafeInteger(now) && Number.isSafeInteger(request.issued) &&
    Number.isSafeInteger(request.expires) && request.issued <= now &&
    now < request.expires &&
    request.expires - request.issued === timeout;
}

// Host-side handler. Only the already pinned profile may be launched, even
// when a caller attempts to supply additional settings in the request.
export function managementHandler(
  manager: WorkspaceManager,
  now = Date.now,
  requestCurrent: () => boolean = () => true,
): Exchange {
  return (frame, deadline) => {
    try {
      const m: Request = decode(frame);
      if (
        Object.keys(m).length !== 8 || m.version !== 1 ||
        m.lineage !== manager.binding.lineage ||
        !sameProfile(m.profile, manager.binding.profile) ||
        typeof m.nonce !== "string" || !/^[0-9a-f-]{36}$/.test(m.nonce) ||
        !timely(m, now()) || m.expires !== deadline ||
        (m.operation === "inventory"
          ? m.generation !== null
          : !validGeneration(m.generation!))
      ) return;
      const current = () => requestCurrent() && timely(m, now());
      const gen = m.generation!;
      let receipt: Receipt;
      switch (m.operation) {
        case "inventory":
          receipt = manager.inventory();
          break;
        case "cleanup":
          receipt = manager.cleanupInventory(gen);
          break;
        case "start":
          receipt = manager.start(gen, current);
          break;
        case "fence":
          receipt = manager.fenceOrphan(gen);
          break;
        case "retire":
          receipt = manager.retire(gen);
          break;
        case "sample": {
          const result = manager.sample(
            gen,
            m.nonce,
            current,
          );
          receipt = result ? { state: "sample", ...result } : unknown;
          break;
        }
        default:
          return;
      }
      if (!timely(m, now())) return;
      const untracked = manager.hasUntrackedWorkspace();
      return encode({
        ...m,
        profile: manager.binding.profile,
        receipt,
        ...(untracked ? { untracked: true } : {}),
      });
    } catch {
      // The manager may already have committed intent. The client must
      // reconcile through inventory and retirement, never repeat a create.
      return;
    }
  };
}

export class ManagedSandbox implements Sandbox {
  private readonly binding: Binding;
  private owner?: string;
  private held = false;
  get untrackedWorkspace() {
    return this.held;
  }
  constructor(
    binding: Binding,
    private exchange: Exchange,
    private now = Date.now,
  ) {
    this.binding = pin(binding);
  }
  get lineage() {
    return this.binding.lineage;
  }
  get limits() {
    return this.binding.profile.limits;
  }
  private request(operation: Operation, generation: string | null): Receipt {
    try {
      if (this.held && (operation === "start" || operation === "sample")) {
        return unknown;
      }
      if (operation !== "inventory" && !validGeneration(generation!)) {
        return unknown;
      }
      const issued = this.now();
      const m: Request = {
        version: 1,
        lineage: this.binding.lineage,
        profile: this.binding.profile,
        nonce: crypto.randomUUID(),
        issued,
        expires: issued + timeout,
        operation,
        generation,
      };
      if (!timely(m, issued)) return unknown;
      const frame = this.exchange(encode(m), m.expires);
      if (!frame || !timely(m, this.now())) return unknown;
      const reply = decode(frame);
      if (
        !Object.entries(m).every(([key, v]) =>
          key === "profile" || reply[key] === v
        ) ||
        !sameProfile(reply.profile, this.binding.profile)
      ) return unknown;
      // Relay only the manager's aggregate hold. Cleanup remains available.
      if (reply.untracked === true) this.held = true;
      const r: Receipt = reply.receipt;
      if (
        this.held && (operation === "sample" || operation === "start" ||
          (operation === "inventory" &&
            (r.state === "active" ||
              (r.state === "idle" && r.ready !== false))))
      ) return unknown;
      if (
        operation === "inventory" && r.state === "unknown" && "denial" in r &&
        r.denial
      ) {
        const { generation, reason } = r.denial;
        if (
          validGeneration(generation) &&
          ["network", "resource", "clock", "legacy", "profile", "measurement"]
            .includes(reason)
        ) return { ...unknown, denial: { generation, reason } };
        return unknown;
      }
      if (operation === "inventory" || operation === "cleanup") {
        if (
          r.state === "idle" && operation === "inventory" &&
          Object.keys(r).length === 2 && typeof r.ready === "boolean"
        ) {
          return { state: "idle", ready: r.ready };
        }
        if (
          r.state === "idle" && operation === "cleanup" &&
          Object.keys(r).length === 1
        ) {
          return { state: "idle" };
        }
        // Cleanup observations are generation-bound. They never grant use.
        if (
          r.state === "active" && validGeneration(r.generation) &&
          (operation === "cleanup"
            ? r.generation === generation
            : "fenced" in r && r.fenced === false)
        ) {
          return { state: "active", generation: r.generation };
        }
        return unknown;
      }
      if (!generation || !("generation" in r) || r.generation !== generation) {
        return unknown;
      }
      if (operation === "start" && r.state === "started") {
        return { state: "started", generation };
      }
      if (operation === "fence" && r.state === "fenced") {
        return { state: "fenced", generation };
      }
      if (
        operation === "retire" && r.state === "retired" &&
        (r.outcome === "exited" || r.outcome === "never-started") &&
        r.resourcesDeleted === true && r.startFenced === true
      ) {
        return {
          state: "retired",
          generation,
          outcome: r.outcome,
          resourcesDeleted: true,
          startFenced: true,
        };
      }
      if (
        operation === "sample" && r.state === "sample" && measured(r.usage) &&
        typeof r.network === "boolean"
      ) {
        return {
          state: "sample",
          generation,
          usage: r.usage,
          network: r.network,
        };
      }
    } catch {
      return unknown;
    }
    return unknown;
  }
  inventory(): Inventory {
    const value = this.request("inventory", null);
    return value.state === "unknown" || value.state === "idle" ||
        value.state === "active"
      ? value
      : unknown;
  }
  cleanupInventory(id: string): Inventory {
    const value = this.request("cleanup", id);
    return value.state === "idle" || value.state === "active" ? value : unknown;
  }
  start(id: string, limits: Limits): StartReceipt {
    if (!sameLimits(limits, this.binding.profile.limits)) return unknown;
    const value = this.request("start", id);
    if (value.state === "started") this.owner = id;
    return value.state === "started" ? value : unknown;
  }
  retire(id: string): Retirement {
    const value = this.request("retire", id);
    return value.state === "retired" ? value : unknown;
  }
  fenceOrphan(id: string): OwnerFence {
    const value = this.request("fence", id);
    return value.state === "fenced" ? value : unknown;
  }
  // Worker asks the manager directly. A delayed or omitted observer sample
  // cannot replace this generation-bound measurement.
  sample(generation: string): Measurement {
    const r = this.request("sample", generation);
    if (r.state !== "sample") throw Error("Workspace sample unavailable");
    return { generation: r.generation, usage: r.usage, network: r.network };
  }
  permits(usage: Limits, network = false) {
    if (!this.owner || !within(usage, this.binding.profile.limits, network)) {
      return false;
    }
    const inventory = this.inventory();
    return inventory.state === "active" && inventory.generation === this.owner;
  }
}
