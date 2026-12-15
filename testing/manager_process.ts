import { contention } from "../sqlite_contention.ts";
import { initializeReceiver, openReceiver } from "../receiver_store.ts";
import { exerciseRoles } from "./managed_roles.ts";
import { monitorVerified } from "../loop.ts";
import { inspectSnapshot, snapshotDigest } from "../snapshot.ts";
import { Supervisor } from "../supervisor.ts";
import { Queue } from "../queue.ts";
import { opened } from "../demo.ts";
import { StartUnconfirmed, Worker } from "../worker.ts";
import { DatabaseSync } from "node:sqlite";
import {
  channelExchange,
  channelReceiver,
  initializeChannel,
  serveChannel,
} from "../manager_channel.ts";
import { ManagedSandbox } from "../managed_sandbox.ts";
import {
  initializeManager,
  type Profile,
  WorkspaceManager,
  type WorkspaceRuntime,
} from "../workspace_manager.ts";
import { defaults } from "../worker.ts";

export const profile: Profile = {
  runtime: "runsc",
  rootless: true,
  uid: 1001,
  gid: 1001,
  freshWorkspace: true,
  privateHome: true,
  hostMounts: false,
  controlSocket: false,
  serviceCredentials: false,
  network: "none",
  limits: { ...defaults },
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Manager process exercise failed");
}
function files(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid fixture");
  return [".test/channel-" + id, ".test/host-" + id];
}
const phases = {
  crash: 75,
  recover: 0,
  measurement: 76,
  cleanup: 0,
  deleted: 81,
  recorded: 82,
  release: 0,
  untracked: 83,
  held: 0,
} as const;
const rolePhases = { roles: 0 } as const;
const interruptedPhases = { interruptedList: 86, replayHold: 0 } as const;
const busyPhases = { busy: 85, replayHold: 0 } as const;
const duplicatePhases = { duplicate: 84, recheck: 0 } as const;
export async function managerChild(id: string, phase: string, lineage: string) {
  const [channelPath, hostPath] = files(id);
  const db = new DatabaseSync(hostPath),
    transport = new DatabaseSync(channelPath);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 10000);
  const unknown = { state: "unknown" } as const;
  try {
    let samples = 0;
    const expected = phase === "replayHold"
      ? 0
      : phase === "recheck"
      ? 1
      : phase === "recover"
      ? 2
      : phase === "cleanup" || phase === "roles"
      ? 3
      : phase === "release" || phase === "held"
      ? 4
      : undefined;
    // The last retirement can predate this process. End only when the
    // supervisor has completed its final inventory read and closed its pipe.
    let finished = false;
    if (expected !== undefined) {
      void Deno.stdin.read(new Uint8Array(1)).then((n) => {
        finished = n === null;
        stop.abort();
      });
    }
    let hideProof = phase === "recorded";
    const duplicate = () =>
      phase === "duplicate" &&
      !!db.prepare("SELECT 1 FROM synthetic WHERE duplicate=1").get();
    const blockers: DatabaseSync[] = [];
    const runtime: WorkspaceRuntime = {
      list: () => {
        if (duplicate()) {
          const entry = { generation: "1/1", profile, accessRevoked: false };
          return { complete: true, workspaces: [entry, { ...entry }] };
        }
        if (phase === "interruptedList") {
          // Both writers become unavailable only after inspection has begun.
          blockers.push(
            new DatabaseSync(hostPath),
            new DatabaseSync(channelPath),
          );
          for (const peer of blockers) peer.exec("BEGIN IMMEDIATE");
        }
        if (
          phase === "untracked" || phase === "busy" ||
          phase === "interruptedList"
        ) {
          return {
            complete: false,
            workspaces: [{ generation: "91/1", profile, accessRevoked: false }],
          };
        }
        return {
          complete: true,
          workspaces: db.prepare("SELECT gen FROM synthetic WHERE active=1")
            .all()
            .map((r) => ({
              generation: String(r.gen),
              profile,
              accessRevoked: false,
            })),
        };
      },
      create(generation) {
        if (
          !db.prepare("INSERT OR IGNORE INTO synthetic(gen,active) VALUES(?,1)")
            .run(
              generation,
            ).changes
        ) return unknown;
        // Lose the manager after a durable physical creation, before its receipt.
        if (phase === "crash") Deno.exit(phases.crash);
        return { state: "started", generation };
      },
      retire(generation) {
        // The synthetic host owns a durable deletion receipt. An empty
        // inventory alone is not evidence of successful retirement.
        const removed = db.prepare(
          "UPDATE synthetic SET active=0, deletions=deletions+1 WHERE gen=? AND active=1",
        ).run(generation).changes;
        if (removed && phase === "deleted") Deno.exit(phases.deleted);
        if (hideProof) {
          hideProof = false;
          return unknown;
        }
        if (
          !db.prepare(
            "SELECT 1 FROM synthetic WHERE gen=? AND active=0 AND deletions=1",
          ).get(generation)
        ) return unknown;

        return {
          state: "retired",
          generation,
          outcome: "exited",
          resourcesDeleted: true,
          startFenced: true,
          workspaceDeleted: true,
          homeDeleted: true,
          limitsReleased: true,
        };
      },
      revokeLostOwner: () => unknown,
      measure: (generation, nonce) => {
        if (phase === "measurement" && ++samples === 2) {
          Deno.exit(phases.measurement);
        }
        return {
          generation,
          nonce,
          usage: { cpu: 1, memoryMiB: 32, diskMiB: 32, seconds: 1 },
          network: false,
        };
      },
    };
    const manager = new WorkspaceManager(db, runtime, { profile, lineage });
    if (phase === "interruptedList") {
      const poll = channelReceiver(transport, manager);
      db.exec("PRAGMA busy_timeout=0");
      while (!stop.signal.aborted) {
        try {
          if (poll()) throw Error("Expected both stores busy");
        } catch (error) {
          if (!contention(error) || !manager.inventoryHoldPending) throw error;
          check(
            blockers.length === 2 &&
              blockers.every((peer) => peer.isTransaction),
          );
          check(
            db.prepare("SELECT untracked FROM manager_identity").get()
                  ?.untracked === 0 &&
              transport.prepare(
                  "SELECT lineage FROM channel_inventory_hold WHERE id=1",
                ).get()?.lineage === lineage,
          );
          Deno.exit(interruptedPhases.interruptedList);
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw Error("Missing interrupted inventory");
    }
    if (phase === "busy") {
      const poll = channelReceiver(transport, manager);
      const peer = new DatabaseSync(hostPath);
      db.exec("PRAGMA busy_timeout=0");
      peer.exec("BEGIN IMMEDIATE");
      while (!poll()) {
        if (stop.signal.aborted) throw Error("No inventory request");
        await new Promise((r) => setTimeout(r, 5));
      }
      check(
        manager.hasUntrackedWorkspace() &&
          peer.prepare("SELECT untracked FROM manager_identity").get()
              ?.untracked === 0,
      );
      Deno.exit(busyPhases.busy);
    }
    if (phase === "untracked") {
      const status = manager.inventory.bind(manager);
      manager.inventory = () => {
        check(status().state === "unknown");
        Deno.exit(phases.untracked);
      };
    }
    if (phase === "duplicate") {
      const status = manager.inventory.bind(manager);
      manager.inventory = () => {
        const inventory = status();
        if (duplicate()) {
          check(
            inventory.state === "unknown" && manager.hasUntrackedWorkspace(),
          );
          Deno.exit(duplicatePhases.duplicate);
        }
        return inventory;
      };
    }
    if (phase === "recorded") {
      const retire = manager.retire.bind(manager);
      manager.retire = (generation) => {
        const result = retire(generation);
        if (result.state === "retired") Deno.exit(phases.recorded);
        return result;
      };
    }
    await serveChannel(transport, manager, stop.signal);
    const retired = db.prepare(
      "SELECT count(*) AS n FROM synthetic WHERE active=0",
    ).get()?.n;
    const recorded = db.prepare(
      "SELECT count(*) AS n FROM manager_slots WHERE phase='retired' AND outcome='exited'",
    ).get()?.n;
    if (
      !finished || expected === undefined || retired !== expected ||
      recorded !== expected
    ) {
      throw Error(
        `Manager ${phase} ended (supervisor finished=${finished}) with ${retired} retired workspaces and ${recorded} receipts (expected ${
          expected ?? "process exit"
        })`,
      );
    }
  } finally {
    clearTimeout(timer);
    db.close();
    transport.close();
  }
}
// Both writers are quiescent after child exit. Inspect detached copies only.
async function verifyCopies(
  queue: string,
  manager: string,
  phase: string,
  wire?: string,
  registration?: string,
) {
  const copies: string[] = [];
  const copy = (source: string) => {
    const digest = snapshotDigest(source);
    const path = Deno.makeTempFileSync({ dir: ".test" });
    copies.push(path);
    Deno.copyFileSync(source, path);
    return { path, digest };
  };
  try {
    const q = copy(queue);
    const host = copy(manager);
    const result = inspectSnapshot(q.path, q.digest, host);
    if (wire && registration) {
      const inputs = [q, host, copy(wire), copy(registration)];
      const args = inputs.flatMap((x) => [x.path, x.digest]);
      const run = () =>
        new Deno.Command("deno", {
          args: [
            "run",
            "--cached-only",
            "--no-prompt",
            "--deny-net",
            "--deny-write",
            // Detached DB checks also need to establish that no sidecars exist.
            "--allow-read=" + copies.flatMap((p, i) =>
              i === 3 ? [p] : [p, p + "-wal", p + "-journal", p + "-shm"]
            ).join(","),
            "snapshot.ts",
            ...args,
          ],
          clearEnv: true,
          env: { DENO_NO_UPDATE_CHECK: "1" },
          stdin: "null",
        }).output();
      const pass = await run();
      check(pass.success && !pass.stderr.length);
      const report = JSON.parse(new TextDecoder().decode(pass.stdout));
      check(
        report.releaseAllowed === false &&
          report.workspaces.channelChecked === true &&
          report.workspaces.registrationChecked === true,
      );
      args[7] = host.digest;
      const denied = await run();
      check(denied.code === 1 && !denied.stdout.length);
      check(inputs.every((x) => snapshotDigest(x.path) === x.digest));
    }
    if (phase === "held") {
      check(!result);
      return;
    }
    const slots = result?.workspaces;
    check(
      result && !result.releaseAllowed && slots &&
        slots.pending === Number(phase !== "release") &&
        slots.retired === (phase === "release" ? 4 : 3) &&
        slots.retiring === Number(phase === "deleted") &&
        slots.unapplied === Number(phase === "recorded"),
    );
  } finally {
    for (const path of copies) Deno.removeSync(path);
  }
}

export async function exerciseManager() {
  await runManager(rolePhases);
  await runManager(phases);
  await runManager(duplicatePhases);
  await runManager(busyPhases);
  await runManager(interruptedPhases);
}
async function checkManagerStatus(
  host: string,
  wire: string,
  registration: string,
  state: string,
) {
  const paths = [host, wire, registration];
  const before = paths.map(snapshotDigest);
  const result = await new Deno.Command("deno", {
    args: [
      "run",
      "--cached-only",
      "--no-prompt",
      "--deny-net",
      "--deny-write",
      "--allow-read=" + paths.join(","),
      "manager_inspection.ts",
      ...paths,
    ],
    clearEnv: true,
    env: { DENO_NO_UPDATE_CHECK: "1" },
    stdin: "null",
  }).output();
  check(
    result.code === (state === "no-pending-record" ? 0 : 2) &&
      !result.stderr.length &&
      new TextDecoder().decode(result.stdout).trim() ===
        JSON.stringify({ state, releaseAllowed: false }),
  );
  check(paths.every((p, i) => snapshotDigest(p) === before[i]));
}
async function runManager(sequence: Record<string, number>) {
  Deno.mkdirSync(".test", { recursive: true });
  const id = crypto.randomUUID(), [channelPath, hostPath] = files(id);
  const queuePath = channelPath + "-queue";
  const roles = sequence === rolePhases;
  if (roles) initializeReceiver(queuePath, 7);
  let q = roles ? openReceiver(queuePath, 7) : new Queue(queuePath);
  if (!roles) {
    q.receive(opened(1));
    q.receive(opened(2));
  }
  const db = new DatabaseSync(hostPath),
    transport = new DatabaseSync(channelPath);
  try {
    const binding = initializeManager(db, profile);
    db.exec(
      "CREATE TABLE synthetic(gen TEXT PRIMARY KEY,active INTEGER NOT NULL,duplicate INTEGER NOT NULL DEFAULT 0,deletions INTEGER NOT NULL DEFAULT 0)",
    );
    initializeChannel(transport, binding);
    const registration = hostPath + "-binding";
    Deno.writeTextFileSync(registration, JSON.stringify(binding), {
      createNew: true,
    });
    const connect = () =>
      new ManagedSandbox(
        binding,
        channelExchange(transport, binding, 2000),
      );
    let client = connect();
    let owner: Supervisor | undefined;
    for (const [phase, expected] of Object.entries(sequence)) {
      const child = new Deno.Command("deno", {
        args: [
          "run",
          "--no-prompt",
          "--cached-only",
          "--deny-net",
          "--allow-read=" + channelPath + "," + hostPath,
          "--allow-write=" + channelPath + "," + hostPath,
          "testing/manager_process.ts",
          id,
          phase,
          binding.lineage,
        ],
        stdin: expected === 0 ? "piped" : "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).spawn();
      const failures: unknown[] = [];
      try {
        const worker = new Worker(q, client);
        if (phase === "roles") {
          await exerciseRoles(q, {
            queuePath,
            installation: 7,
            channelPath,
            binding,
          });
        } else if (phase === "busy" || phase === "interruptedList") {
          check(client.inventory().state === "unknown");
          check(
            transport.prepare("SELECT lineage FROM channel_inventory_hold")
              .get()?.lineage === binding.lineage,
          );
          check(!transport.prepare("SELECT 1 FROM channel_frame").get());
        } else if (phase === "replayHold") {
          const fresh = connect();
          check(fresh.start("1/1", defaults).state === "unknown");
          check(fresh.untrackedWorkspace);
          check(
            !transport.prepare("SELECT 1 FROM channel_inventory_hold").get(),
          );
          check(
            db.prepare("SELECT untracked FROM manager_identity").get()
              ?.untracked === 1,
          );
          check(!db.prepare("SELECT 1 FROM synthetic").get());
          check(!db.prepare("SELECT 1 FROM manager_slots").get());
        } else if (phase === "duplicate") {
          const job = worker.start();
          check(job?.issue === 1 && client.sample("1/1").generation === "1/1");
          db.exec("UPDATE synthetic SET duplicate=1 WHERE gen='1/1'");
          check(client.inventory().state === "unknown");
        } else if (phase === "recheck") {
          const fresh = connect();
          check(
            fresh.inventory().state === "unknown" && fresh.untrackedWorkspace,
          );
          q.prepareStop(q.get(1)!, "1/1", {
            stage: "blocked",
            reason: "inventory unconfirmed",
          });
          // The known instance can be retired, but a single receipt does
          // not prove that every instance has gone. Retain the queue slot.
          for (let i = 0; i < 2; i++) {
            check(!new Worker(q, fresh).recover("1/1") && q.occupied());
            check(q.claim() === null && q.get(2)?.attempt === 0);
            check(
              db.prepare("SELECT deletions FROM synthetic WHERE gen='1/1'")
                .get()?.deletions === 1,
            );
          }
          const idle = fresh.inventory();
          check(idle.state === "idle" && idle.ready === false);
          check(fresh.start("2/1", defaults).state === "unknown");
          check(!db.prepare("SELECT 1 FROM synthetic WHERE gen='2/1'").get());
        } else if (phase === "untracked") {
          check(client.inventory().state === "unknown");
        } else if (phase === "held") {
          const status = client.inventory();
          check(
            status.state === "idle" && status.ready === false &&
              client.untrackedWorkspace,
          );
          const controller = new AbortController();
          const fresh = connect();
          check(!fresh.untrackedWorkspace);
          await monitorVerified(new Supervisor(q, fresh), {
            intervalMs: 1000,
            observationMs: 3000,
            signal: controller.signal,
            observe: () => Promise.resolve({ quotaAvailable: true }),
            quotaAvailable: () => true,
            request: () =>
              Promise.reject(Error("No external request expected")),
            record: () => {},
          }, () => {
            controller.abort();
            return Promise.resolve();
          });
          const row = q.observations.report()?.find((r) => r.key === "worker");
          check(
            fresh.untrackedWorkspace && row && "result" in row &&
              row.result === "workspaceUntracked",
          );
          check(!JSON.stringify(row).includes("91/1"));
          check(
            worker.start() === null && !q.occupied() &&
              q.claimCandidate()?.issue === 5,
          );
          check(client.start("5/1", defaults).state === "unknown");
          check(client.retire("91/1").state === "unknown");
          check(
            !db.prepare(
              "SELECT 1 FROM manager_slots WHERE generation IN ('91/1','5/1')",
            ).get(),
          );
          check(!db.prepare("SELECT 1 FROM synthetic WHERE gen='5/1'").get());
        } else if (phase === "crash") {
          let lost = false;
          try {
            worker.start();
          } catch (error) {
            lost = error instanceof StartUnconfirmed;
          }
          check(
            lost && q.occupied() && q.sessions().length === 0 &&
              q.stopPlan(q.get(1)!)?.next.stage === "blocked",
          );
          q.close();
          q = new Queue(queuePath);
        } else if (phase === "measurement") {
          q.receive(opened(3));
          q.receive(opened(4));
          owner = new Supervisor(q, client);
          check(
            owner.tick({ quotaAvailable: true }) === "started" &&
              owner.worker.owns("3/1"),
          );
          let lost = false;
          try {
            client.sample("3/1");
          } catch {
            lost = true;
          }
          check(
            lost && q.occupied() && q.claim() === null &&
              q.get(4)?.attempt === 0,
          );
        } else if (phase === "cleanup") {
          const result = client.inventory();
          check(
            result.state === "unknown" &&
              result.denial?.reason === "measurement" &&
              result.denial.generation === "3/1",
          );
          check(owner && q.claim() === null);
          const lifetime = owner.worker.lifetime("3/1");
          check(
            !lifetime.aborted &&
              owner.tick({ quotaAvailable: true }) === "stopped",
          );
          check(
            lifetime.aborted && !q.occupied() &&
              q.get(3)?.reason === "resource policy unconfirmed" &&
              q.get(4)?.attempt === 0,
          );
        } else if (phase === "deleted" || phase === "recorded") {
          if (phase === "deleted") {
            q.receive(opened(5));
            const job = worker.start();
            check(job?.issue === 4);
            check(
              !worker.stop(job, "durable-4", {
                stage: "reporter",
                reason: "fixture",
              }),
            );
          } else {
            const inventory = client.inventory();
            check(inventory.state === "idle" && inventory.ready === false);
            // First read has no proof. The second loses the committed receipt.
            check(!worker.recover("4/1") && q.occupied() && q.claim() === null);
            check(
              db.prepare(
                "SELECT phase FROM manager_slots WHERE generation='4/1'",
              ).get()?.phase === "retiring",
            );
            check(!worker.recover("4/1"));
          }
          q.close();
          q = new Queue(queuePath);
          client = connect();
          check(q.occupied() && q.claim() === null && q.get(5)?.attempt === 0);
          check(q.stopPlan(q.get(4)!)?.ref === "durable-4");
          check(
            db.prepare("SELECT phase FROM manager_slots WHERE generation='4/1'")
              .get()?.phase === (phase === "deleted" ? "retiring" : "retired"),
          );
          check(
            db.prepare("SELECT deletions FROM synthetic WHERE gen='4/1'").get()
              ?.deletions === 1,
          );
        } else if (phase === "release") {
          check(worker.recover("4/1"));
          check(
            !q.occupied() && q.get(4)?.stage === "reporter" &&
              q.claimCandidate()?.issue === 5,
          );
          check(!worker.recover("4/1"));
        } else {
          check(client.inventory().state === "unknown");
          check(client.start("2/1", defaults).state === "unknown");
          check(client.cleanupInventory("1/1").state === "active");
          check(
            q.claim() === null && worker.recover("1/1") &&
              q.get(1)?.reason === "workspace start unconfirmed",
          );
          check(client.start("1/1", defaults).state === "unknown");
          const next = worker.start();
          check(next?.issue === 2 && worker.owns("2/1"));
          check(client.sample("2/1").generation === "2/1");
          check(
            worker.stop(next, "checkpoint", {
              stage: "reporter",
              reason: "fixture",
            }) && !q.occupied(),
          );
        }
      } catch (error) {
        failures.push(error);
      }
      if (expected === 0) {
        await child.stdin.close().catch((error) => failures.push(error));
      }
      const status = await child.status;
      if (status.code !== expected) {
        failures.push(
          Error(`Manager exit ${status.code}, expected ${expected}`),
        );
      }
      if (failures.length) {
        throw new AggregateError(
          failures,
          `Manager exercise failed during ${phase}`,
        );
      }
      if (
        sequence === interruptedPhases || phase === "release" ||
        phase === "crash"
      ) {
        await checkManagerStatus(
          hostPath,
          channelPath,
          registration,
          sequence === interruptedPhases
            ? "inventory-held"
            : phase === "crash"
            ? "slot-pending"
            : "no-pending-record",
        );
      }
      if (["deleted", "recorded", "release", "held"].includes(phase)) {
        await verifyCopies(
          queuePath,
          hostPath,
          phase,
          phase === "release" ? channelPath : undefined,
          registration,
        );
      }
    }
    if (roles) return;
    if (
      sequence === busyPhases || sequence === duplicatePhases ||
      sequence === interruptedPhases
    ) {
      await verifyCopies(queuePath, hostPath, "held");
      return;
    }
    check(
      db.prepare(
            "SELECT count(*) AS n FROM manager_slots WHERE phase='retired' AND outcome='exited'",
          ).get()?.n === 4 &&
        db.prepare(
            "SELECT count(*) AS n FROM synthetic WHERE active=0 AND deletions=1",
          ).get()?.n === 4,
    );
  } finally {
    db.close();
    transport.close();
    q.close();
    if (roles) {
      Deno.removeSync(queuePath + ".supervisor.lock");
      Deno.removeSync(channelPath + ".supervisor.lock");
    }
    Deno.removeSync(queuePath);
    Deno.removeSync(channelPath);
    Deno.removeSync(hostPath);
    Deno.removeSync(hostPath + "-binding");
  }
}
if (import.meta.main) {
  if (Deno.args.length === 3) {
    await managerChild(Deno.args[0], Deno.args[1], Deno.args[2]);
  } else await exerciseManager();
}
