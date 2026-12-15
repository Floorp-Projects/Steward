import { reserveSupervisor } from "./supervisor_lock.ts";
import { savedStopPlan } from "./stop_policy.ts";
import { DatabaseSync } from "node:sqlite";
import {
  checkInstallation,
  configuredInstallation,
  openExistingIntake,
} from "./existing_queue.ts";
import { ManagedSandbox } from "./managed_sandbox.ts";
import { channelExchange } from "./manager_channel.ts";
import { currentManagedClaim } from "./workspace_evidence.ts";
import { pin, validGeneration } from "./workspace_manager.ts";
import { key, Worker } from "./worker.ts";

// Explicit, one-shot recovery on the supervisor host. Never choose a
// generation from the queue for the operator or infer a missing profile.
export function recoverWorkspace(
  args: readonly string[],
  installation?: number,
) {
  const [action, generation, queuePath, channelPath, registration] = args;
  if (
    args.length !== 5 ||
    !["--pending", "--orphan", "--check"].includes(action) ||
    !validGeneration(generation)
  ) throw Error("Invalid recovery request");
  for (const path of [queuePath, channelPath, registration]) {
    const file = Deno.lstatSync(path);
    if (
      !file.isFile || !file.size || (path === registration && file.size > 8192)
    ) throw Error("Expected existing recovery inputs");
  }
  const input = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      Deno.readFileSync(registration),
    ),
  );
  if (typeof input?.lineage !== "string" || Object.keys(input).length !== 2) {
    throw Error("Invalid registration");
  }
  const binding = pin(input);
  const check = new DatabaseSync(queuePath, { readOnly: true });
  try {
    check.exec("BEGIN");
    checkInstallation(check, installation);
    if (!currentManagedClaim(check, binding.lineage, generation)) {
      return "mismatch";
    }
    const mode = check.prepare("SELECT mode FROM settings WHERE id=1").get()
      ?.mode;
    const stops = check.prepare(
      "SELECT issue||'/'||attempt AS generation,plan FROM stops LIMIT 2",
    ).all();
    if (
      (mode !== "running" && mode !== "paused" && mode !== "emergency") ||
      stops.length > 1 ||
      (stops.length === 1 &&
        (stops[0].generation !== generation || !savedStopPlan(stops[0].plan)))
    ) return "mismatch";
    const pending = mode === "emergency" || stops.length === 1;
    if (action === "--check") {
      // Only inspect existing ledgers. This says nothing about owner loss.
      const channel = new DatabaseSync(channelPath, { readOnly: true });
      try {
        channel.exec("BEGIN");
        if (
          channel.prepare("SELECT lineage FROM channel_identity WHERE id=1")
            .get()?.lineage !== binding.lineage
        ) return "mismatch";
        channel.prepare(
          "SELECT slot,id,phase,deadline,request,response FROM channel_frame LIMIT 0",
        ).all();
        if (
          channel.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='channel_inventory_hold'",
          ).get()
        ) {
          const hold = channel.prepare(
            "SELECT id,lineage FROM channel_inventory_hold",
          ).all();
          if (hold.length) {
            return hold.length === 1 && hold[0].id === 1 &&
                hold[0].lineage === binding.lineage
              ? "inventory-held"
              : "mismatch";
          }
        }
        return pending ? "pending" : "owner-unconfirmed";
      } finally {
        channel.close();
      }
    }
    if (pending !== (action === "--pending")) return "mismatch";
  } finally {
    if (check.isTransaction) check.exec("ROLLBACK");
    check.close();
  }
  using reservation = reserveSupervisor(queuePath, channelPath);
  if (!reservation) return "supervisor-busy";
  const transport = new DatabaseSync(channelPath);
  try {
    const host = new ManagedSandbox(
      binding,
      channelExchange(transport, binding),
    );
    const q = openExistingIntake(queuePath, installation);
    try {
      const state = q.readView(() => {
        const j = q.workingJob();
        if (
          !j || key(j) !== generation ||
          !q.currentManagedClaim(binding.lineage, generation)
        ) return;
        return q.stopPlan(j) || q.mode() === "emergency"
          ? "--pending"
          : "--orphan";
      });
      if (state !== action) return "mismatch";
      const worker = new Worker(q, host);
      const done = action === "--pending"
        ? worker.recover(generation)
        : worker.reconcileOrphan(generation);
      return done ? "retired" : "unconfirmed";
    } finally {
      q.close();
    }
  } finally {
    transport.close();
  }
}

if (import.meta.main) {
  try {
    const state = recoverWorkspace(Deno.args, configuredInstallation());
    console.log(JSON.stringify({ state }));
    if (
      state === "mismatch" || state === "unconfirmed" ||
      state === "inventory-held" || state === "supervisor-busy"
    ) Deno.exitCode = 2;
  } catch {
    console.error("Workspace recovery unconfirmed.");
    Deno.exitCode = 1;
  }
}
