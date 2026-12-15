import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import { Queue } from "../queue.ts";
import { ManagedSandbox } from "../managed_sandbox.ts";
import { Worker } from "../worker.ts";
import {
  channelExchange,
  initializeChannel,
  serveChannel,
} from "../manager_channel.ts";
import {
  initializeManager,
  WorkspaceManager,
  type WorkspaceRuntime,
} from "../workspace_manager.ts";
import { profile } from "./manager_process.ts";

function check(value: unknown, phase: string): asserts value {
  if (!value) throw Error("Orphan recovery failed during " + phase);
}
const crashed = 73, generation = "1/1";
function paths(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Unexpected fixture");
  const root = ".test/orphan-" + id;
  return [root + "-queue", root + "-channel", root + "-registration"];
}
function loseOwner(id: string) {
  const [queue, channel, file] = paths(id);
  const binding = JSON.parse(Deno.readTextFileSync(file));
  const q = new Queue(queue);
  const host = new ManagedSandbox(
    binding,
    channelExchange(new DatabaseSync(channel), binding),
  );
  const job = new Worker(q, host).start();
  check(
    job?.issue === 1 && job.attempt === 1 && !q.stopPlan(job),
    "initial claim",
  );
  Deno.exit(crashed);
}

// Run the actual synchronous supervisor and recovery commands in child
// processes. The simulated host's observation is independent of child exit.
export async function exerciseOrphan() {
  Deno.mkdirSync(".test", { recursive: true });
  const id = crypto.randomUUID();
  const [queue, channel, file] = paths(id);
  const q = new Queue(queue),
    transport = new DatabaseSync(channel),
    db = new DatabaseSync(":memory:");
  const stop = new AbortController();
  const unknown = { state: "unknown" } as const;
  let running = false,
    lost = false,
    revoked = false,
    creates = 0,
    deletions = 0,
    checks = 0;
  const runtime: WorkspaceRuntime = {
    list: () => ({
      complete: true,
      workspaces: running
        ? [{ generation, profile, accessRevoked: revoked }]
        : [],
    }),
    create(gen) {
      creates++;
      if (gen !== generation || running || revoked) return unknown;
      running = true;
      return { state: "started", generation };
    },
    measure: (generation, nonce) => ({
      generation,
      nonce,
      network: false,
      usage: { cpu: 1, memoryMiB: 32, diskMiB: 32, seconds: 1 },
    }),
    revokeLostOwner(gen) {
      checks++;
      if (!lost || gen !== generation) return unknown;
      revoked = true;
      return { state: "lost", generation, accessRevoked: true };
    },
    retire(gen) {
      if (!revoked || gen !== generation) return unknown;
      if (running) {
        running = false;
        deletions++;
        return unknown;
      }
      if (deletions !== 1) return unknown;
      return {
        state: "retired",
        generation,
        outcome: "exited",
        resourcesDeleted: true,
        workspaceDeleted: true,
        homeDeleted: true,
        limitsReleased: true,
        startFenced: true,
      };
    },
  };
  const run = (args: string[]) =>
    new Deno.Command("deno", {
      args: [
        "run",
        "--no-prompt",
        "--cached-only",
        "--deny-net",
        "--allow-read=" + [queue, channel, file].join(","),
        ...(args.includes("--check")
          ? ["--deny-write"]
          : ["--allow-write=" + [queue, channel].join(",")]),
        ...args,
      ],
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
    }).output();
  async function recover(action: string, expected: string, gen = generation) {
    const result = await run([
      "recover_workspace.ts",
      action,
      gen,
      queue,
      channel,
      file,
    ]);
    check(
      result.code ===
          (["mismatch", "unconfirmed"].includes(expected) ? 2 : 0) &&
        !result.stderr.length &&
        new TextDecoder().decode(result.stdout).trim() ===
          JSON.stringify({ state: expected }),
      action + " " + expected,
    );
  }
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const binding = initializeManager(db, profile);
    initializeChannel(transport, binding);
    Deno.writeTextFileSync(file, JSON.stringify(binding), { createNew: true });
    const listening = serveChannel(
      transport,
      new WorkspaceManager(db, runtime, binding),
      stop.signal,
    );
    try {
      check(
        (await run(["testing/orphan_process.ts", id])).code === crashed,
        "owner exit",
      );
      const job = q.workingJob()!;
      check(job?.issue === 1 && !q.stopPlan(job), "no durable stop");
      await recover("--check", "owner-unconfirmed");
      await recover("--pending", "mismatch");
      await recover("--orphan", "mismatch", "1/2");
      check(checks === 0, "wrong generation");
      await recover("--orphan", "unconfirmed");
      check(
        Number(checks) === 1 && !q.stopPlan(job) && q.occupied() && !revoked,
        "no proof of owner loss",
      );
      lost = true;
      await recover("--orphan", "unconfirmed");
      check(
        Number(checks) === 2 && revoked && deletions === 1 && q.occupied() &&
          q.stopPlan(job)?.next.stage === "blocked" && !q.workspaceReview(1),
        "missing deletion receipt",
      );
      await recover("--check", "pending");
      await recover("--orphan", "mismatch");
      await recover("--pending", "retired");
      await recover("--check", "mismatch");
      await recover("--pending", "mismatch");
      check(
        q.get(1)?.reason === "workspace owner lost" && !q.occupied() &&
          q.workspaceReview(1)?.outcome === "exited" &&
          !q.resume(1, "generic", "skip") &&
          q.get(2)?.attempt === 0 && creates === 1 && deletions === 1 &&
          Number(checks) === 2 && !q.sessions().length,
        "no replay",
      );
    } finally {
      stop.abort();
      await listening;
    }
  } finally {
    db.close();
    transport.close();
    q.close();
    for (const path of [queue, channel, file]) Deno.removeSync(path);
  }
}
if (import.meta.main) {
  if (Deno.args.length) loseOwner(Deno.args[0]);
  else await exerciseOrphan();
}
