import { initializeReceiver } from "../receiver_store.ts";
import { dashboardApi } from "../dashboard.ts";
import { snapshotDigest } from "../snapshot.ts";
import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import { Queue } from "../queue.ts";
import { runManagedRoles } from "../managed_roles.ts";
import { receiveRole, roleOptions } from "./managed_roles.ts";
import { initializeChannel, serveChannel } from "../manager_channel.ts";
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
async function supervise(id: string, restart: boolean) {
  const [queuePath, channelPath, file] = paths(id);
  const binding = JSON.parse(Deno.readTextFileSync(file));
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 8000);
  let passive = false;
  try {
    await runManagedRoles(
      { queuePath, channelPath, binding, installation: 17 },
      {
        ...roleOptions(1, stop.signal, () => {}),
        prepare(job) {
          if (restart || job.issue !== 1 || job.attempt !== 1) Deno.exit(74);
          Deno.exit(crashed);
        },
        record(state) {
          if (restart) {
            passive = state === "unconfirmed";
            stop.abort();
          }
        },
      },
    );
    check(restart && passive, "passive restart");
  } finally {
    clearTimeout(timer);
  }
}

// Run the actual synchronous supervisor and recovery commands in child
// processes. The simulated host's observation is independent of child exit.
export async function exerciseOrphan() {
  Deno.mkdirSync(".test", { recursive: true });
  const id = crypto.randomUUID();
  const [queue, channel, file] = paths(id);
  const manager = queue + "-manager";
  try {
    await exerciseQueue(id, queue, channel, file, manager);
    await checkDetached(queue, manager);
  } finally {
    for (
      const path of [
        queue,
        channel,
        file,
        manager,
        queue + ".supervisor.lock",
        channel + ".supervisor.lock",
      ]
    ) removeFixture(path);
  }
}
function removeFixture(path: string) {
  try {
    Deno.removeSync(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
async function exerciseQueue(
  id: string,
  queue: string,
  channel: string,
  file: string,
  manager: string,
) {
  initializeReceiver(queue, 17);
  const q = new Queue(queue),
    transport = new DatabaseSync(channel),
    db = new DatabaseSync(manager);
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
      // The child must own both reservations throughout physical creation.
      for (const path of [queue, channel]) {
        using contender = Deno.openSync(path + ".supervisor.lock", {
          write: true,
        });
        check(!contender.tryLockSync(true), "cross-process reservation");
      }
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
        "--allow-env=STEWARD_INSTALLATION_ID",
        "--allow-read=" + [queue, channel, file].join(","),
        ...(args.includes("--check") ? ["--deny-write"] : [
          "--allow-write=" +
          [
            queue,
            channel,
            queue + ".supervisor.lock",
            channel + ".supervisor.lock",
          ].join(","),
        ]),
        ...args,
      ],
      clearEnv: true,
      env: { STEWARD_INSTALLATION_ID: "17", DENO_NO_UPDATE_CHECK: "1" },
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
          ([
              "mismatch",
              "unconfirmed",
              "supervisor-busy",
              "channel-pending",
              "inventory-held",
            ].includes(expected)
            ? 2
            : 0) &&
        !result.stderr.length &&
        new TextDecoder().decode(result.stdout).trim() ===
          JSON.stringify({ state: expected }),
      action + " " + expected,
    );
  }
  try {
    const origin = "https://dashboard.invalid";
    const api = dashboardApi({
      queue: q,
      origin,
      worker: "supervised",
      identify: () => ({ id: "google/synthetic", grants: ["view", "hours"] }),
    });
    const saved = await api(
      new Request(origin + "/api", {
        method: "POST",
        headers: {
          origin,
          "Content-Type": "text/plain",
          "X-Steward-Command": crypto.randomUUID(),
          "X-Steward-Revision": String(q.modeRevision()),
        },
        body:
          "/hours 2026-01-01 investigation=98765 review=0 rework=1 supervision=2 research=4 release=3",
      }),
    );
    check(saved.status === 200, "weekly baseline");
    receiveRole(q, 1);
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
      const restart = await run(["testing/orphan_process.ts", id, "restart"]);
      check(
        restart.success && q.occupied() && !q.stopPlan(job) && creates === 1 &&
          !checks,
        "restart without adoption",
      );
      for (const path of [queue, channel]) {
        using other = Deno.openSync(path + ".supervisor.lock", { write: true });
        check(other.tryLockSync(true), "peer lock");
        await recover("--check", "owner-unconfirmed");
        await recover("--orphan", "supervisor-busy");
      }
      await recover("--check", "owner-unconfirmed");
      transport.exec(
        "INSERT INTO channel_frame VALUES(1,'synthetic',1,x'00','claimed',NULL)",
      );
      await recover("--check", "channel-pending");
      check(
        transport.prepare("SELECT phase FROM channel_frame").get()?.phase ===
          "claimed",
        "check retained old claim",
      );
      transport.exec("DELETE FROM channel_frame");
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
      {
        using other = Deno.openSync(channel + ".supervisor.lock", {
          write: true,
        });
        check(other.tryLockSync(true), "pending peer lock");
        await recover("--pending", "supervisor-busy");
        check(q.occupied() && deletions === 1, "pending contention");
      }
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
  }
}
// Only closed synthetic files are copied. The child cannot write or even
// read the supervisor's queue, manager channel or registration.
async function checkDetached(source: string, owner: string) {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const queue = dir + "/queue", manager = dir + "/manager";
  try {
    Deno.copyFileSync(source, queue);
    Deno.copyFileSync(owner, manager);
    const inventory = snapshotDigest(manager);
    const inspect = async (valid: boolean) => {
      const digest = snapshotDigest(queue);
      const result = await new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--deny-write",
          "--allow-read=" + dir,
          "snapshot.ts",
          queue,
          digest,
          manager,
          inventory,
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).output();
      check(
        digest === snapshotDigest(queue) &&
          inventory === snapshotDigest(manager),
        "read-only",
      );
      const output = new TextDecoder().decode(result.stdout);
      if (!valid) {
        check(
          result.code === 1 && !output &&
            new TextDecoder().decode(result.stderr).trim() ===
              "Snapshot unverified. Keep delivery and workers stopped.",
          "inconsistent copy",
        );
        return;
      }
      const state = JSON.parse(output);
      check(
        result.code === 0 && !result.stderr.length &&
          !output.includes("98765") && !output.includes("synthetic") &&
          state.releaseAllowed === false && state.weeklyTotals === 1 &&
          state.retirements?.verified === 1 &&
          state.retirements?.unconfirmed === 0 &&
          state.workspaces?.retired === 1 && !state.working,
        "combined evidence",
      );
    };
    await inspect(true);
    for (
      const sql of [
        "UPDATE weekly_hours SET review=1",
        "DELETE FROM workspace_starts",
      ]
    ) {
      Deno.copyFileSync(source, queue);
      const db = new DatabaseSync(queue);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      await inspect(false);
    }
  } finally {
    for (const path of [queue, manager]) removeFixture(path);
    Deno.removeSync(dir);
  }
}

if (import.meta.main) {
  if (Deno.args.length) {
    await supervise(Deno.args[0], Deno.args[1] === "restart");
  } else await exerciseOrphan();
}
