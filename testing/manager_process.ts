import { Supervisor } from "../supervisor.ts";
import { Queue } from "../queue.ts";
import { opened } from "../demo.ts";
import { StartUnconfirmed, Worker } from "../worker.ts";
import { DatabaseSync } from "node:sqlite";
import {
  channelExchange,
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
const crash = 75, interruptedSample = 76;
export async function managerChild(id: string, phase: string, lineage: string) {
  const [channelPath, hostPath] = files(id);
  const db = new DatabaseSync(hostPath),
    transport = new DatabaseSync(channelPath);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 10000);
  const unknown = { state: "unknown" } as const;
  try {
    let samples = 0;
    const expected = phase === "recover"
      ? 2
      : phase === "cleanup"
      ? 3
      : undefined;
    const runtime: WorkspaceRuntime = {
      list: () => {
        if (
          expected !== undefined && db.prepare(
              "SELECT count(*) AS n FROM manager_slots WHERE phase='retired'",
            ).get()?.n === expected
        ) stop.abort();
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
          !db.prepare("INSERT OR IGNORE INTO synthetic VALUES(?,1)").run(
            generation,
          ).changes
        ) return unknown;
        // Lose the manager after a durable physical creation, before its receipt.
        if (phase === "crash") Deno.exit(crash);
        return { state: "started", generation };
      },
      retire(generation) {
        if (
          !db.prepare("UPDATE synthetic SET active=0 WHERE gen=?").run(
            generation,
          ).changes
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
          Deno.exit(interruptedSample);
        }
        return {
          generation,
          nonce,
          usage: { cpu: 1, memoryMiB: 32, diskMiB: 32, seconds: 1 },
          network: false,
        };
      },
    };
    await serveChannel(
      transport,
      new WorkspaceManager(db, runtime, { profile, lineage }),
      stop.signal,
    );
    const retired = db.prepare(
      "SELECT count(*) AS n FROM synthetic WHERE active=0",
    ).get()?.n;
    if (expected === undefined || retired !== expected) {
      throw Error(
        `Manager ${phase} ended with ${retired} retired workspaces (expected ${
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
export async function exerciseManager() {
  Deno.mkdirSync(".test", { recursive: true });
  const id = crypto.randomUUID(), [channelPath, hostPath] = files(id);
  const queuePath = channelPath + "-queue";
  let q = new Queue(queuePath);
  q.receive(opened(1));
  q.receive(opened(2));
  const db = new DatabaseSync(hostPath),
    transport = new DatabaseSync(channelPath);
  try {
    const binding = initializeManager(db, profile);
    db.exec(
      "CREATE TABLE synthetic(gen TEXT PRIMARY KEY,active INTEGER NOT NULL)",
    );
    initializeChannel(transport, binding);
    const client = new ManagedSandbox(
      binding,
      channelExchange(transport, binding, 2000),
    );
    let owner: Supervisor | undefined;
    for (const phase of ["crash", "recover", "measurement", "cleanup"]) {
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
        stdin: "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).spawn();
      const failures: unknown[] = [];
      try {
        const worker = new Worker(q, client);
        if (phase === "crash") {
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
      const status = await child.status;
      const expected = phase === "crash"
        ? crash
        : phase === "measurement"
        ? interruptedSample
        : 0;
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
    }
    check(
      db.prepare(
        "SELECT count(*) AS n FROM manager_slots WHERE phase='retired' AND outcome='exited'",
      ).get()?.n === 3,
    );
  } finally {
    db.close();
    transport.close();
    q.close();
    Deno.removeSync(queuePath);
    Deno.removeSync(channelPath);
    Deno.removeSync(hostPath);
  }
}
if (import.meta.main) {
  if (Deno.args.length === 3) {
    await managerChild(Deno.args[0], Deno.args[1], Deno.args[2]);
  } else await exerciseManager();
}
