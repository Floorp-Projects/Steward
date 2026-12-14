import { DatabaseSync } from "node:sqlite";
import { initializeManager, WorkspaceManager } from "./workspace_manager.ts";
import { profile } from "./testing/manager_process.ts";
import { ManagedSandbox, managementHandler } from "./managed_sandbox.ts";
import { Worker } from "./worker.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { MockServices } from "./outbox.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Snapshot mismatch");
}
Deno.test("隔離コピーは送信後に古くなっても読み取り専用で集計し、破損・別世代・付随ファイルを拒否", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/source.sqlite", copy = dir + "/offline.sqlite";
  let q = new Queue(path);
  const receiver = new MockServices();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    check(q.claim()?.issue === 1);
    q.outbox.drain({
      lookup: () => ({ kind: "unknown" }),
      apply(key, op) {
        receiver.apply(key, op);
        throw Error("lost");
      },
    });
    const pending = q.outbox.pending();
    check(
      pending.some((p) => p.uncertain) && pending.some((p) => !p.uncertain),
    );
    q.close();
    snapshotDigest(path);
    Deno.copyFileSync(path, copy);
    q = new Queue(path);
    const digest = snapshotDigest(copy);
    q.outbox.drain(receiver);
    check(q.outbox.pending().length < pending.length);
    const count = receiver.effects().length;
    const state = inspectSnapshot(copy, digest);
    check(
      state?.working === 1 && state.outstanding === pending.length &&
        state.uncertain === pending.filter((p) => p.uncertain).length,
    );
    check(state.releaseAllowed === false && state.branchChecks === 0);
    check(state.jiraTransitions === 0);
    check(
      snapshotDigest(copy) === digest && receiver.effects().length === count,
    );
    check(!inspectSnapshot(copy, "sha256:" + "0".repeat(64)));
    for (const suffix of ["-wal", "-journal", "-shm"]) {
      Deno.writeTextFileSync(copy + suffix, "pending");
      check(!inspectSnapshot(copy, digest));
      Deno.removeSync(copy + suffix);
    }
    Deno.truncateSync(copy, 512);
    check(
      !inspectSnapshot(copy, digest) &&
        !inspectSnapshot(copy, snapshotDigest(copy)),
    );
    check(!inspectSnapshot(dir + "/absent", digest));
  } finally {
    q.close();
    receiver.close();
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
Deno.test("作業キューと管理台帳の隔離コピーで別の管理先・世代の過不足・終了結果の相違を検出し運転は許可しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const qp = dir + "/q", mp = dir + "/m";
  const q = new Queue(qp), db = new DatabaseSync(mp);
  const binding = initializeManager(db, profile);
  let current = "", network = false;
  const runtime = new WorkspaceManager(db, {
    list: () => ({
      complete: true,
      workspaces: current
        ? [{ generation: current, profile, accessRevoked: false }]
        : [],
    }),
    create(generation) {
      current = generation;
      return { state: "started", generation };
    },
    measure: (generation, nonce) => ({
      generation,
      nonce,
      usage: { cpu: 1, memoryMiB: 1, diskMiB: 1, seconds: 1 },
      network,
    }),
    revokeLostOwner: () => ({ state: "unknown" }),
    retire(generation) {
      current = "";
      return {
        state: "retired",
        generation,
        outcome: "exited",
        resourcesDeleted: true,
        startFenced: true,
        limitsReleased: true,
        homeDeleted: true,
        workspaceDeleted: true,
      };
    },
  }, binding);
  const w = new Worker(
    q,
    new ManagedSandbox(binding, managementHandler(runtime)),
  );
  function copy(path: string, label: string) {
    const target = path + label;
    snapshotDigest(path);
    Deno.copyFileSync(path, target);
    return { path: target, digest: snapshotDigest(target) };
  }
  try {
    q.receive(opened(87651));
    q.receive(opened(87652));
    const empty = copy(mp, "0");
    const a = w.start()!;
    const live = copy(qp, "1"), before = copy(mp, "1");
    check(!inspectSnapshot(live.path, live.digest, empty));
    const state = inspectSnapshot(live.path, live.digest, before);
    check(
      state?.workspaces?.pending === 1 && !state.releaseAllowed &&
        state.workspaces.unapplied === 0,
    );
    network = true;
    check(runtime.sample("87651/1", "test")?.network);
    network = false;
    const denied = inspectSnapshot(live.path, live.digest, copy(mp, "denied"));
    check(
      denied?.workspaces?.restricted === 1 && denied.workspaces.pending === 1,
    );
    check(w.stop(a, "checkpoint", { stage: "blocked", reason: "fixture" }));
    const released = copy(qp, "2"), after = copy(mp, "2");
    check(
      inspectSnapshot(live.path, live.digest, after)?.workspaces?.unapplied ===
        1,
    );
    check(!inspectSnapshot(released.path, released.digest, before));
    const done = inspectSnapshot(released.path, released.digest, after);
    check(
      done?.workspaces?.retired === 1 && done.workspaces.pending === 0 &&
        done.workspaces.restricted === 0 &&
        !done.releaseAllowed,
    );
    check(
      !JSON.stringify(done).includes(binding.lineage) &&
        !JSON.stringify(done).includes("87651"),
    );
    check(
      snapshotDigest(released.path) === released.digest &&
        snapshotDigest(after.path) === after.digest,
    );
    check(
      !inspectSnapshot(released.path, released.digest, {
        ...after,
        digest: before.digest,
      }),
    );
    check(w.start()?.issue === 87652);
    check(!inspectSnapshot(released.path, released.digest, copy(mp, "3")));
    const alter = new DatabaseSync(after.path);
    try {
      alter.exec("UPDATE manager_slots SET observed=0,outcome='never-started'");
      check(
        !inspectSnapshot(released.path, released.digest, copy(after.path, "a")),
      );
      alter.exec(
        "UPDATE manager_slots SET observed=1,outcome='exited',contradiction=1",
      );
      check(
        !inspectSnapshot(released.path, released.digest, copy(after.path, "b")),
      );
      alter.exec(
        "UPDATE manager_slots SET contradiction=0;UPDATE manager_identity SET lineage='other'",
      );
      check(
        !inspectSnapshot(released.path, released.digest, copy(after.path, "c")),
      );
    } finally {
      alter.close();
    }
  } finally {
    q.close();
    db.close();
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
