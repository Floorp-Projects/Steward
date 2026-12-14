import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import {
  type Exchange,
  ManagedSandbox,
  managementHandler,
} from "./managed_sandbox.ts";
import { Queue } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import { defaults, key, StartUnconfirmed, Worker } from "./worker.ts";
import {
  initializeManager,
  type Profile,
  WorkspaceManager,
  type WorkspaceRuntime,
} from "./workspace_manager.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
function throws(fn: () => unknown, type: new () => Error = Error) {
  try {
    fn();
  } catch (error) {
    if (error instanceof type) return;
    throw error;
  }
  throw Error("expected failure");
}
const profile: Profile = {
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
const usage = { cpu: 1, memoryMiB: 256, diskMiB: 128, seconds: 6 };
const unknown = { state: "unknown" } as const;
function synthetic() {
  const active = new Map<string, Profile>(),
    created = new Set<string>(),
    retired = new Set<string>();
  const calls = { creates: 0, retires: 0, revocations: 0 };
  const runtime: WorkspaceRuntime = {
    list: () => ({
      complete: true,
      workspaces: [...active].map(([generation, profile]) => ({
        generation,
        profile,
      })),
    }),
    create(generation, settings) {
      calls.creates++;
      if (active.size || retired.has(generation)) return unknown;
      active.set(generation, structuredClone(settings));
      created.add(generation);
      return { state: "started", generation };
    },
    revokeLostOwner() {
      calls.revocations++;
      return unknown;
    },
    retire(generation) {
      calls.retires++;
      active.delete(generation);
      retired.add(generation);
      return {
        state: "retired",
        generation,
        outcome: created.has(generation) ? "exited" : "never-started",
        startFenced: true,
        resourcesDeleted: true,
        homeDeleted: true,
        limitsReleased: true,
        workspaceDeleted: true,
      };
    },
    measure: (generation, nonce) => ({
      generation,
      nonce,
      network: false,
      usage,
    }),
  };
  return { active, calls, runtime };
}
function setup(path = ":memory:") {
  const db = new DatabaseSync(path), binding = initializeManager(db, profile);
  const runtime = synthetic();
  const clock = { now: 100000 };
  const time = () => clock.now;
  const server = managementHandler(
    new WorkspaceManager(db, runtime.runtime, binding),
    time,
  );
  const client = (send: Exchange = server) =>
    new ManagedSandbox(binding, send, time);
  return { db, binding, ...runtime, clock, time, server, client };
}

Deno.test("専用管理台帳は新規作成と再接続を区別し、履歴喪失・別管理先・構成変更時に動かさない", () => {
  const { db, client, binding, runtime, server, calls, time } = setup();
  const missing = new DatabaseSync(":memory:");
  try {
    throws(() => new WorkspaceManager(missing, runtime, binding));
    throws(() => initializeManager(db, profile));
    const other = initializeManager(missing, profile);
    throws(() => new WorkspaceManager(missing, runtime, binding));
    eq(
      new ManagedSandbox(other, server, time).start("1/1", defaults).state,
      "unknown",
    );
    const changed = { ...binding, profile: { ...profile, uid: 1002 } };
    throws(() => new WorkspaceManager(db, runtime, changed));
    eq(
      new ManagedSandbox(changed, server, time).start("1/1", defaults).state,
      "unknown",
    );
    for (
      const change of [
        { uid: 0 },
        { gid: 0 },
        { rootless: false },
        { runtime: "unapproved" },
        { hostMounts: true },
        { controlSocket: true },
        { serviceCredentials: true },
        { network: "other" },
        { freshWorkspace: false },
        { privateHome: false },
        { limits: { ...defaults, cpu: 3 } },
        { limits: { ...defaults, seconds: 0 } },
        { limits: { ...defaults, diskMiB: NaN } },
        { limits: { ...defaults, memoryMiB: Infinity } },
      ]
    ) {
      const invalid = {
        ...binding,
        profile: { ...profile, ...change } as Profile,
      };
      throws(() => new ManagedSandbox(invalid, server, time));
    }
    const control = client();
    for (
      const id of ["0/1", "1/0", "01/2", "2/1/1", "2/1 ", "1/9007199254740992"]
    ) {
      eq(control.start(id, defaults).state, "unknown");
    }
    eq(control.start("1/1", { ...defaults, seconds: 1 }).state, "unknown");
    eq(calls.creates, 0);
  } finally {
    db.close();
    missing.close();
  }
});

Deno.test("作業世代を越えた起動・廃棄を防ぎ、同じ削除完了を再起動後も回答する", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, binding, client, runtime, calls, time } = setup(path);
  const q = new Queue();
  let store = db;
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const w = new Worker(q, client());
    const j = w.start()!;
    eq(key(j), "1/1");
    eq(client().start("2/1", defaults).state, "unknown");
    eq(client().retire("2/1").state, "unknown");
    eq(calls.retires, 0);
    eq(w.stop(j, "saved", { stage: "blocked", reason: "pause" }), true);
    db.close();
    store = new DatabaseSync(path);
    const next = new ManagedSandbox(
      binding,
      managementHandler(new WorkspaceManager(store, runtime, binding), time),
      time,
    );
    eq(next.retire("1/1").state, "retired");
    eq(calls.retires, 1);
    eq(next.start("1/1", defaults).state, "unknown");
    const current = new Worker(q, next);
    eq(key(current.start()!), "2/1");
    eq(next.retire("1/1").state, "unknown");
    eq(calls.retires, 1);
    eq(current.owns("2/1"), true);
  } finally {
    q.close();
    store.close();
    Deno.removeSync(path);
  }
});

Deno.test("起動後の応答喪失・期限切れは作業を始めず、一覧と削除証拠を照合した場合だけ解放", () => {
  for (const mode of ["lost", "expired", "wrong", "malformed"]) {
    const { db, server, client, clock, calls } = setup();
    const q = new Queue();
    try {
      q.receive(opened(1));
      const sandbox = client((bytes, deadline) => {
        const reply = server(bytes, deadline);
        if (
          reply &&
          JSON.parse(new TextDecoder().decode(bytes)).operation === "start"
        ) {
          if (mode === "lost") return;
          if (mode === "expired") clock.now = deadline;
          if (mode === "wrong") {
            return new TextEncoder().encode(JSON.stringify({
              ...JSON.parse(new TextDecoder().decode(reply)),
              receipt: { state: "started", generation: "2/2" },
            }));
          }
          if (mode === "malformed") return new Uint8Array([255]);
        }
        return reply;
      });
      const worker = new Worker(q, sandbox);
      throws(() => worker.start(), StartUnconfirmed);
      eq(worker.owns("1/1"), false);
      eq(q.get(1)?.stage, "working");
      eq(q.stopPlan(q.get(1)!)?.next.stage, "blocked");
      eq(client().start("1/1", defaults).state, "unknown");
      eq(calls.creates, 1);
      eq(new Worker(q, client()).recover("1/1"), true);
      eq(q.get(1)?.reason, "workspace start unconfirmed");
    } finally {
      db.close();
      q.close();
    }
  }
});

Deno.test("作成要求が遅着しても失効済み世代に作成しない。期限切れと他操作の応答も拒否", () => {
  const { db, server, client, clock, calls } = setup();
  try {
    let delayed!: Uint8Array, expires = 0;
    const pending = client((bytes, deadline) => {
      delayed = bytes;
      expires = deadline;
      return undefined;
    });
    eq(pending.start("3/1", defaults).state, "unknown");
    const r = client().retire("3/1");
    eq(r.state === "retired" && r.outcome, "never-started");
    const late = server(delayed, expires)!;
    eq(calls.creates, 0);
    eq(client(() => late).inventory().state, "unknown");
    eq(pending.start("5/1", defaults).state, "unknown");
    clock.now = expires;
    eq(server(delayed, expires), undefined);
    eq(calls.creates, 0);
    let old!: Uint8Array;
    eq(client((frame, d) => old = server(frame, d)!).inventory().state, "idle");
    eq(client(() => old).inventory().state, "unknown");
    eq(
      client((frame, d) =>
        server(
          new TextEncoder().encode(JSON.stringify({
            ...JSON.parse(new TextDecoder().decode(frame)),
            extra: "not part of the contract",
          })),
          d,
        )
      ).start("6/1", defaults).state,
      "unknown",
    );
    eq(calls.creates, 0);
  } finally {
    db.close();
  }
});

Deno.test("作成中の再起動では空の一覧だけで新規着手せず、未作成の確証を要求", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, binding, runtime, time, client, calls } = setup(path);
  const second = new DatabaseSync(path);
  try {
    const peer = new ManagedSandbox(
      binding,
      managementHandler(new WorkspaceManager(second, runtime, binding), time),
      time,
    );
    const create = runtime.create, retire = runtime.retire;
    runtime.create = () => unknown;
    eq(client().start("1/1", defaults).state, "unknown");
    runtime.create = create;
    eq(peer.start("2/1", defaults).state, "unknown");
    eq(peer.start("1/1", defaults).state, "unknown");
    eq(calls.creates, 0);
    runtime.retire = () => unknown;
    eq(peer.retire("1/1").state, "unknown");
    eq(client().start("2/1", defaults).state, "unknown");
    runtime.retire = retire;
    const proof = peer.retire("1/1");
    eq(proof.state === "retired" && proof.outcome, "never-started");
    eq(client().start("2/1", defaults).state, "started");
    eq(calls.creates, 1);
  } finally {
    db.close();
    second.close();
    Deno.removeSync(path);
  }
});

Deno.test("有効な構成の実測が不一致なら起動を認めず、異なる世代や複数の環境を削除しない", () => {
  const { db, runtime, active, client, calls } = setup();
  try {
    const create = runtime.create;
    runtime.create = (generation, expected) => {
      const receipt = create(generation, expected);
      active.get(generation)!.uid = 0;
      return receipt;
    };
    const control = client();
    eq(control.start("7/1", defaults).state, "unknown");
    eq(control.inventory().state, "unknown");
    active.set("8/1", profile);
    eq(control.inventory().state, "unknown");
    eq(control.retire("7/1").state, "unknown");
    eq(control.retire("8/1").state, "unknown");
    active.delete("7/1");
    eq(control.inventory().state, "unknown");
    eq(control.retire("7/1").state, "unknown");
    eq(calls.retires, 0);
    active.delete("8/1");
    active.set("7/1", { ...profile, uid: 0 });
    eq(control.retire("7/1").state, "retired");
    eq(calls.retires, 1);
  } finally {
    db.close();
  }
});

Deno.test("失効確認なしで所有者を切り替えない。失効応答だけ消失しても再起動後に保留復旧", () => {
  const { db, runtime, server, client, calls, binding, time } = setup();
  const q = new Queue();
  try {
    q.receive(opened(7));
    const original = new Worker(q, client());
    const job = original.start()!;
    const other = new Worker(q, client());
    eq(other.reconcileOrphan(key(job)), false);
    eq(original.owns(key(job)), true);
    runtime.revokeLostOwner = () => ({
      state: "lost",
      generation: "9/1",
      accessRevoked: true,
    });
    eq(other.reconcileOrphan(key(job)), false);
    eq(calls.retires, 0);
    runtime.revokeLostOwner = (generation) => ({
      state: "lost",
      generation,
      accessRevoked: true,
    });
    const lost = client((bytes, d) => {
      server(bytes, d);
      return undefined;
    });
    eq(lost.fenceOrphan(key(job)).state, "unknown");
    eq(original.owns(key(job)), false);
    runtime.revokeLostOwner = () => {
      throw Error("must use durable receipt");
    };
    const restarted = client(
      managementHandler(new WorkspaceManager(db, runtime, binding), time),
    );
    throws(() => restarted.sample(key(job)));
    const retire = runtime.retire;
    runtime.retire = () => unknown;
    eq(new Worker(q, restarted).reconcileOrphan(key(job)), false);
    eq(original.owns(key(job)), false);
    runtime.retire = retire;
    eq(new Worker(q, restarted).recover(key(job)), true);
    eq(q.get(7)?.stage, "blocked");
    eq(q.get(7)?.reason, "workspace owner lost");
    eq(calls.retires, 1);
  } finally {
    db.close();
    q.close();
  }
});

Deno.test("稼働を示す証拠は未作成応答で打ち消せず、各削除証拠が揃うまで枠を維持", () => {
  for (
    const change of [
      { outcome: "never-started" },
      { generation: "2/2" },
      { outcome: "unconfirmed" },
      { workspaceDeleted: false },
      { homeDeleted: false },
      { limitsReleased: false },
      { startFenced: false },
      { resourcesDeleted: false },
    ]
  ) {
    const { db, runtime, client } = setup();
    const q = new Queue();
    try {
      q.receive(opened(1));
      q.receive(opened(2));
      const w = new Worker(q, client());
      const j = w.start()!;
      const retire = runtime.retire;
      runtime.retire = (id) =>
        ({ ...retire(id), ...change }) as ReturnType<
          WorkspaceRuntime["retire"]
        >;
      eq(w.stop(j, "saved", { stage: "blocked", reason: "held" }), false);
      eq(q.get(1)?.stage, "working");
      eq(client().inventory().state, "idle");
      eq(w.start(), null);
      eq(client().start("2/1", defaults).state, "unknown");
      runtime.retire = retire;
      eq(new Worker(q, client()).recover(key(j)), true);
      eq(q.get(1)?.stage, "blocked");
    } finally {
      db.close();
      q.close();
    }
  }
});

Deno.test("完了直後に管理応答を失っても削除を再発行せず、一覧が確定してから解放", () => {
  const { db, runtime, client, server, calls } = setup();
  const q = new Queue();
  try {
    q.receive(opened(1));
    const w = new Worker(
      q,
      client((frame, deadline) => {
        const response = server(frame, deadline);
        if (
          JSON.parse(new TextDecoder().decode(frame)).operation !== "retire"
        ) return response;
      }),
    );
    const job = w.start()!;
    eq(w.stop(job, "saved", { stage: "blocked", reason: "held" }), false);
    const peer = new Worker(q, client());
    const list = runtime.list;
    runtime.list = () => unknown;
    eq(peer.recover(key(job)), false);
    eq(q.get(1)?.stage, "working");
    runtime.list = list;
    eq(peer.recover(key(job)), true);
    eq(calls.retires, 1);
  } finally {
    db.close();
    q.close();
  }
});

Deno.test("一覧に残留する間は完了証明を保存せず、稼働の遅着と未作成の矛盾も拒否", () => {
  const { db, runtime, active, client } = setup();
  try {
    const control = client();
    eq(control.start("3/1", defaults).state, "started");
    const retire = runtime.retire;
    runtime.retire = (id) => {
      const proof = retire(id);
      active.set(id, profile);
      return proof;
    };
    eq(control.retire("3/1").state, "unknown");
    runtime.retire = () => unknown;
    active.clear();
    eq(control.retire("3/1").state, "unknown");
    runtime.retire = retire;
    eq(control.retire("3/1").state, "retired");
    active.set("3/1", profile);
    eq(control.inventory().state, "unknown");
    active.clear();
    runtime.retire = () => unknown;
    eq(control.start("3/2", defaults).state, "unknown");
    eq(control.retire("3/1").state, "unknown");
    runtime.retire = retire;
    eq(control.retire("3/1").state, "retired");
    eq(control.retire("3/2").state, "retired");
    active.set("3/2", profile);
    eq(control.inventory().state, "unknown");
    active.clear();
    eq(control.retire("3/2").state, "unknown");
  } finally {
    db.close();
  }
});

Deno.test("管理経由の世代別計測で CPU、メモリ、ディスク、時間、通信の超過を停止", () => {
  for (
    const resource of [
      "cpu",
      "memoryMiB",
      "diskMiB",
      "seconds",
      "network",
    ] as const
  ) {
    const { db, runtime, client } = setup();
    const q = new Queue();
    try {
      q.receive(opened(1));
      const control = client(), supervisor = new Supervisor(q, control);
      eq(supervisor.tick({ quotaAvailable: true }), "started");
      const tick = () =>
        supervisor.tick({
          quotaAvailable: true,
          sample: control.sample("1/1"),
        });
      eq(tick(), "working");
      throws(() => control.sample("1/2"));
      runtime.measure = (generation) => ({
        generation,
        nonce: "late",
        network: false,
        usage,
      });
      throws(() => control.sample("1/1"));
      runtime.measure = (_, nonce) => ({
        generation: "2/1",
        nonce,
        network: false,
        usage,
      });
      throws(() => control.sample("1/1"));
      runtime.measure = (generation, nonce) => ({
        generation,
        nonce,
        network: false,
        usage: { ...usage, cpu: -1 },
      });
      throws(() => control.sample("1/1"));
      runtime.measure = (generation, nonce) => ({
        generation,
        nonce,
        network: resource === "network",
        usage: resource === "network"
          ? usage
          : { ...usage, [resource]: defaults[resource] + 1 },
      });
      eq(tick(), "stopped");
      eq(
        q.get(1)?.reason,
        resource === "network"
          ? "network not permitted"
          : "resource limit exceeded",
      );
      eq(control.inventory().state, "idle");
      eq(control.permits(usage), false);
    } finally {
      db.close();
      q.close();
    }
  }
});
