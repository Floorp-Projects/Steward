import { Checkpoints } from "../checkpoints.ts";
import { opened, sample } from "../demo.ts";
import { Queue } from "../queue.ts";

import { driverFixture, evidence, fake } from "./role_fixture.ts";
import { MockGVisor, Worker } from "../worker.ts";
import type { WorkspaceHandoff } from "../workspace_handoff.ts";

export const lineage = crypto.randomUUID();
const base = "b".repeat(40);
export const change = Uint8Array.of(0, 17, 0, 255);
export const plan = {
  approval: 23,
  next: "synthetic next step",
  condition: "synthetic condition",
};
export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Workspace handoff assertion failed");
}

export function setup(
  manager: string | null = lineage,
  path = ":memory:",
  data = ":memory:",
) {
  const q = new Queue(path), store = new Checkpoints(data);
  const host = Object.assign(
      new MockGVisor(),
      manager ? { lineage: manager } : {},
    ),
    worker = new Worker(q, host);
  const { driver, prompts, loaded } = driverFixture();
  const installs: Parameters<WorkspaceHandoff["install"]>[0][] = [];
  const observed: string[] = [], calls: string[] = [];
  const bytes = change.slice();
  let latest: typeof installs[number] | undefined;
  const handoff: WorkspaceHandoff = {
    lineage,
    maxBytes: 100,
    store,
    capture(origin) {
      check(host.active?.id === origin.source && origin.sha === sample.sha);
      check(host.active.files.get("approved") === change.toHex());
      return Promise.resolve({ ...origin, base, bytes });
    },
    review(request) {
      check(request.lineage === lineage && request.author === 3);
      return Promise.resolve({
        ...request,
        ...plan,
        approved: true,
        eligible: request.destination !== null,
        validUntil: Date.now() + 60000,
      });
    },
    async inspect(destination) {
      check(host.active?.id === destination.generation);
      if (!host.active.files.size) return { ...destination, state: "clean" };
      check(latest && host.active.files.size === 1);
      const effective = Uint8Array.fromHex(host.active.files.get("approved")!);
      const hash = await crypto.subtle.digest("SHA-256", effective);
      return {
        ...latest,
        state: "restored",
        digest: "sha256:" + new Uint8Array(hash).toHex(),
      };
    },
    install(target, bytes) {
      check(host.active?.id === target.generation && !host.active.files.size);
      installs.push(target);
      latest = target;
      host.active.files.set("approved", bytes.toHex());
      return Promise.resolve();
    },
  };
  driver.handoff = handoff;
  driver.open = ({ issue, attempt, role }) => {
    const generation = issue + "/" + attempt;
    check(host.active?.id === generation);
    calls.push(generation + "/" + role);
    if (role === "triage") {
      observed.push([...host.active.files.values()].join());
    }
    // The previous external ACP session is gone. Only reviewed continuity is available.
    return fake(generation + "/" + role, prompts, loaded, false);
  };
  driver.inspect = (request) => {
    if (request.role === "implement") {
      host.active!.files.set("approved", change.toHex());
      host.active!.files.set("unrelated", "unrelated synthetic file");
    }
    return Promise.resolve(evidence(request));
  };
  q.receive(opened(7));
  const first = worker.start()!;
  return {
    q,
    store,
    host,
    worker,
    first,
    handoff,
    driver,
    installs,
    prompts,
    loaded,
    calls,
    observed,
    bytes,
    close() {
      store.close();
      q.close();
    },
  };
}
