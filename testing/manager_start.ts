import { DatabaseSync } from "node:sqlite";
import {
  channelExchange,
  channelReceiver,
  initializeChannel,
} from "../manager_channel.ts";
import { ManagedSandbox } from "../managed_sandbox.ts";
import {
  initializeManager,
  WorkspaceManager,
  type WorkspaceRuntime,
} from "../workspace_manager.ts";
import { profile } from "./manager_process.ts";
import { eq } from "./signed_case.ts";

const generation = "17/1";
function channelPath(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid fixture");
  return ".test/start-" + id + ".sqlite";
}
// A real supervisor process abandons its request before the frame's longer
// five-second validity period. The manager alone owns the runtime.
function supervisor(id: string, lineage: string) {
  const db = new DatabaseSync(channelPath(id));
  try {
    const binding = { profile, lineage };
    const client = new ManagedSandbox(
      binding,
      channelExchange(db, binding, 500),
    );
    eq(client.start(generation, profile.limits).state, "unknown");
  } finally {
    db.close();
  }
}
export async function exerciseStartDeadline() {
  Deno.mkdirSync(".test", { recursive: true });
  for (const phase of ["inventory", "creation"]) {
    const id = crypto.randomUUID(),
      path = channelPath(id),
      store = path + ".manager";
    const channel = new DatabaseSync(path);
    let db = new DatabaseSync(store);
    try {
      const binding = initializeManager(db, profile);
      initializeChannel(channel, binding);
      let active = false, creates = 0, delayed = false;
      const delay = (at: string) => {
        if (delayed || at !== phase) return;
        delayed = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 650);
      };
      const runtime: WorkspaceRuntime = {
        list() {
          delay("inventory");
          return {
            complete: true,
            workspaces: active
              ? [{ generation, accessRevoked: false, profile }]
              : [],
          };
        },
        create(g) {
          eq(g, generation);
          creates++;
          active = true;
          delay("creation");
          return { state: "started", generation };
        },
        measure: () => ({ state: "unknown" }),
        revokeLostOwner: () => ({ state: "unknown" }),
        retire(g) {
          eq(g, generation);
          const outcome = active ? "exited" : "never-started";
          active = false;
          return {
            generation,
            state: "retired",
            outcome,
            startFenced: true,
            resourcesDeleted: true,
            workspaceDeleted: true,
            homeDeleted: true,
            limitsReleased: true,
          };
        },
      };
      const poll = channelReceiver(
        channel,
        new WorkspaceManager(db, runtime, binding),
      );
      const child = new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=" + path,
          "--allow-write=" + path,
          "testing/manager_start.ts",
          id,
          binding.lineage,
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
        stdin: "null",
      }).spawn();
      const end = performance.now() + 5000;
      try {
        while (performance.now() < end && !poll()) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        eq((await child.status).success, true);
      }
      eq(delayed, true);
      eq(creates, phase === "inventory" ? 0 : 1);
      eq(
        db.prepare("SELECT phase FROM manager_slots WHERE generation=?").get(
          generation,
        )?.phase,
        "creating",
      );
      db.close();
      db = new DatabaseSync(store);
      const restored = new WorkspaceManager(db, runtime, binding);
      eq(restored.start("18/1").state, "unknown");
      eq(restored.start(generation).state, "unknown");
      eq(creates, phase === "inventory" ? 0 : 1);
      const receipt = restored.retire(generation);
      eq(
        receipt.state === "retired" && receipt.outcome,
        phase === "inventory" ? "never-started" : "exited",
      );
      const status = restored.inventory();
      eq(status.state === "idle" && status.ready, true);
    } finally {
      db.close();
      channel.close();
      Deno.removeSync(path);
      Deno.removeSync(store);
    }
  }
}
if (import.meta.main) {
  if (Deno.args.length === 2) supervisor(Deno.args[0], Deno.args[1]);
  else await exerciseStartDeadline();
}
