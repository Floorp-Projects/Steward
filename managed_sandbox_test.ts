import { monitorVerified } from "./loop.ts";
import {
  channelExchange,
  channelReceiver,
  initializeChannel,
  serveChannel,
} from "./manager_channel.ts";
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
    revoked = new Set<string>(),
    created = new Set<string>(),
    retired = new Set<string>();
  const calls = { creates: 0, retires: 0, revocations: 0 };
  const runtime: WorkspaceRuntime = {
    list: () => ({
      complete: true,
      workspaces: [...active].map(([generation, profile]) => ({
        generation,
        profile,
        accessRevoked: revoked.has(generation),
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
  return { active, calls, revoked, runtime };
}
function setup(path = ":memory:", settings = profile) {
  const db = new DatabaseSync(path), binding = initializeManager(db, settings);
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

Deno.test("削除証明の取得後に別監視が再出現を検出したら、再起動後も新しい証明が必要", () => {
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, client, binding, runtime, active, calls } = setup(path);
  const second = new DatabaseSync(path);
  let reopened: DatabaseSync | undefined;
  try {
    db.exec("ALTER TABLE manager_slots DROP COLUMN retirement_revision");
    const control = client(),
      peer = new WorkspaceManager(second, runtime, binding);
    eq(control.start("1/1", defaults).state, "started");
    const retire = runtime.retire, list = runtime.list;
    let interleave = false;
    runtime.retire = (id) => {
      const receipt = retire(id);
      interleave = true;
      return receipt;
    };
    runtime.list = () => {
      const snapshot = list();
      if (interleave) {
        interleave = false;
        active.set("1/1", profile);
        eq(peer.inventory().state, "unknown");
        active.clear();
      }
      return snapshot;
    };
    eq(control.retire("1/1").state, "unknown");
    db.close();
    second.close();
    reopened = new DatabaseSync(path);
    const restart = new WorkspaceManager(reopened, runtime, binding);
    runtime.retire = () => unknown;
    eq(restart.retire("1/1").state, "unknown");
    eq(restart.start("2/1").state, "unknown");
    eq(calls.creates, 1);
    runtime.retire = retire;
    eq(restart.retire("1/1").state, "retired");
    eq(calls.retires, 2);
    eq(restart.start("2/1").state, "started");
  } finally {
    if (db.isOpen) db.close();
    if (second.isOpen) second.close();
    reopened?.close();
    Deno.removeSync(path);
  }
});

Deno.test("終了確認後の一覧取得で応答バッファが再利用されても未作成の証明を終了に変えない", () => {
  const { db, runtime, client } = setup();
  try {
    const control = client(), list = runtime.list, retire = runtime.retire;
    eq(control.start("1/1", defaults).state, "started");
    runtime.retire = (id) => {
      const proof = retire(id);
      if (proof.state === "retired") {
        proof.outcome = "never-started";
        runtime.list = () => {
          proof.outcome = "exited";
          return list();
        };
      }
      return proof;
    };
    eq(control.retire("1/1").state, "unknown");
    eq(control.start("2/1", defaults).state, "unknown");
    runtime.retire = retire;
    eq(control.retire("1/1").state, "retired");
  } finally {
    db.close();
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
      // Malformed and mismatched readings now each retire their own
      // generation. The restart cases below exercise those failures.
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

Deno.test("管理台帳の前世代が確定するまで空の一覧でも別案件を確保しない", () => {
  const { db, runtime, client, calls } = setup();
  const q = new Queue();
  try {
    q.receive(opened(2));
    const create = runtime.create;
    runtime.create = () => unknown;
    eq(client().start("1/1", defaults).state, "unknown");
    runtime.create = create;
    const s = new Supervisor(q, client());
    eq(s.tick({ quotaAvailable: true }), "unconfirmed");
    eq(s.worker.start(), null);
    eq(q.get(2)?.attempt, 0);
    eq(calls.creates, 0);
    eq(client().retire("1/1").state, "retired");
    eq(s.tick({ quotaAvailable: true }), "started");
    eq(q.get(2)?.attempt, 1);
  } finally {
    q.close();
    db.close();
  }
});

Deno.test("管理側が固定した厳しい上限に従い、古い正常値や別世代の計測で超過を無視しない", () => {
  for (const generation of ["1/1", "2/1"]) {
    const limits = { ...defaults, seconds: 10 };
    const { db, runtime, client, active } = setup(":memory:", {
      ...profile,
      limits,
    });
    const q = new Queue();
    try {
      q.receive(opened(1));
      const s = new Supervisor(q, client());
      eq(s.tick({ quotaAvailable: true }), "started");
      eq(active.get("1/1")?.limits.seconds, 10);
      const sample = { generation, usage, network: false };
      eq(s.tick({ quotaAvailable: true, sample }), "working");
      runtime.measure = (id, nonce) => ({
        generation: id,
        nonce,
        usage: { ...usage, seconds: 11 },
        network: false,
      });
      eq(s.tick({ quotaAvailable: true, sample }), "stopped");
      eq(q.get(1)?.reason, "resource limit exceeded");
    } finally {
      q.close();
      db.close();
    }
  }
});

Deno.test("起動直後の欠測では所有権を与えず、作業を始める前に停止を予約", () => {
  const { db, runtime, client } = setup();
  const q = new Queue();
  try {
    q.receive(opened(1));
    runtime.measure = () => unknown;
    const w = new Worker(q, client());
    throws(() => w.start(), StartUnconfirmed);
    eq(w.owns("1/1"), false);
    eq(q.sessions().length, 0);
    eq(new Worker(q, client()).recover("1/1"), true);
    eq(q.get(1)?.reason, "resource policy unconfirmed");
  } finally {
    q.close();
    db.close();
  }
});

Deno.test("監視時に管理側の計測が欠測・遅着・期限切れなら停止し、削除確定まで他の作業を保留", () => {
  for (const mode of ["missing", "delayed", "expired", "error"]) {
    const { db, runtime, client, clock } = setup();
    const q = new Queue();
    try {
      q.receive(opened(1));
      q.receive(opened(2));
      const control = client(), s = new Supervisor(q, control);
      eq(s.tick({ quotaAvailable: true }), "started");
      const signal = s.worker.lifetime("1/1");
      const retire = runtime.retire;
      runtime.retire = () => unknown;
      runtime.measure = (generation, nonce) => {
        if (mode === "missing") return unknown;
        if (mode === "error") throw Error("synthetic observation lost");
        if (mode === "expired") clock.now += 5001;
        return {
          generation,
          nonce: mode === "delayed" ? "old" : nonce,
          usage,
          network: false,
        };
      };
      eq(s.tick({ quotaAvailable: true }), "stopping");
      eq(signal.aborted, true);
      eq(control.inventory().state, "unknown");
      eq(control.permits(usage), false);
      eq(q.get(2)?.attempt, 0);
      runtime.retire = retire;
      eq(new Worker(q, client()).recover("1/1"), true);
      eq(q.get(1)?.reason, "resource policy unconfirmed");
      eq(q.get(2)?.attempt, 0);
    } finally {
      q.close();
      db.close();
    }
  }
});

Deno.test("構成が変化した世代は実行を拒否し、当該世代だけを停止後の復旧対象にする", () => {
  for (const point of ["start", "running", "measurement", "untracked"]) {
    const { db, active, runtime, client, calls } = setup();
    const q = new Queue();
    try {
      q.receive(opened(1));
      const control = client(), s = new Supervisor(q, control);
      const create = runtime.create;
      if (point === "start") {
        runtime.create = (id, settings) => {
          const result = create(id, settings);
          active.get(id)!.uid++;
          return result;
        };
        eq(s.tick({ quotaAvailable: true }), "stopping");
      } else {
        eq(s.tick({ quotaAvailable: true }), "started");
        if (point === "running" || point === "untracked") {
          active.get("1/1")!.uid++;
        } else {
          runtime.measure = (generation, nonce) => {
            active.get(generation)!.uid++;
            return { generation, nonce, usage, network: false };
          };
        }
        const retire = runtime.retire;
        runtime.retire = () => unknown;
        eq(s.tick({ quotaAvailable: true }), "stopping");
        runtime.retire = retire;
      }
      eq(control.inventory().state, "unknown");
      eq(s.worker.owns("1/1"), false);
      eq(control.cleanupInventory("2/1").state, "unknown");
      eq(control.cleanupInventory("1/1").state, "active");
      const recovery = new Worker(q, client());
      if (point === "untracked") {
        active.set("2/1", profile);
        eq(recovery.recover("1/1"), false);
        eq(calls.retires, 0);
        active.delete("2/1");
        eq(recovery.recover("1/1"), false);
        eq(calls.retires, 1);
        eq(q.get(1)?.stage, "working");
        eq(control.start("2/1", defaults).state, "unknown");
        continue;
      }
      eq(recovery.recover("1/1"), true);
      eq(calls.retires, 1);
      eq(q.get(1)?.stage, "blocked");
    } finally {
      q.close();
      db.close();
    }
  }
});

Deno.test("複数の一覧でも既知の世代の稼働は保存し、完了後の再出現には新しい削除証拠を要求", () => {
  const { db, active, client, calls } = setup();
  try {
    const control = client();
    eq(control.start("1/1", defaults).state, "started");
    eq(control.retire("1/1").state, "retired");
    active.set("1/1", profile);
    active.set("9/1", profile);
    eq(control.inventory().state, "unknown");
    active.clear();
    eq(control.start("2/1", defaults).state, "unknown");
    active.set("1/1", profile);
    eq(control.retire("1/1").state, "retired");
    eq(calls.retires, 2);
    eq(client().start("2/1", defaults).state, "unknown");
  } finally {
    db.close();
  }
});
Deno.test("未確認の作成後に複数の一覧で稼働を確認した世代を未作成として終了しない", () => {
  const { db, active, runtime, client } = setup();
  try {
    const control = client();
    eq(client().start("2/1", defaults).state, "started");
    eq(control.permits(usage), false);
    eq(control.retire("2/1").state, "retired");

    runtime.create = () => unknown;
    eq(control.start("3/1", defaults).state, "unknown");
    active.set("3/1", profile);
    active.set("9/1", profile);
    eq(control.inventory().state, "unknown");
    active.clear();
    eq(control.retire("3/1").state, "unknown");
  } finally {
    db.close();
  }
});

Deno.test("失効後の応答を管理側が失っても、一覧の失効記録を優先して復旧には証明を要求", () => {
  const { db, runtime, client, revoked, binding, time } = setup();
  const q = new Queue();
  try {
    q.receive(opened(1));
    const first = new Worker(q, client());
    eq(key(first.start()!), "1/1");
    runtime.revokeLostOwner = (generation) => {
      revoked.add(generation);
      throw Error("synthetic lost receipt");
    };
    eq(new Worker(q, client()).reconcileOrphan("1/1"), false);
    eq(first.owns("1/1"), false);
    eq(q.stopPlan(q.get(1)!), null);
    const restarted = client(
      managementHandler(new WorkspaceManager(db, runtime, binding), time),
    );
    revoked.clear();
    eq(restarted.inventory().state, "unknown");
    throws(() => restarted.sample("1/1"));
    runtime.revokeLostOwner = () => unknown;
    const other = new Worker(q, restarted);
    eq(other.reconcileOrphan("1/1"), false);
    eq(q.stopPlan(q.get(1)!), null);
    runtime.revokeLostOwner = (generation) => ({
      state: "lost",
      generation,
      accessRevoked: true,
    });
    eq(other.reconcileOrphan("1/1"), true);
    eq(q.get(1)?.reason, "workspace owner lost");
  } finally {
    q.close();
    db.close();
  }
});

Deno.test("計測中の緊急停止と別接続による停止予約を、同じ監視周期で通常の進行より優先", () => {
  for (const emergency of [false, true]) {
    const { db, runtime, client } = setup();
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const q = new Queue(path), peer = new Queue(path);
    try {
      q.receive(opened(1));
      const s = new Supervisor(q, client());
      eq(s.tick({ quotaAvailable: true }), "started");
      const signal = s.worker.lifetime("1/1"), measure = runtime.measure;
      runtime.measure = (generation, nonce) => {
        if (emergency) peer.setMode("emergency");
        else {peer.prepareStop(peer.get(1)!, "saved", {
            stage: "blocked",
            reason: "manual",
          });}
        return measure(generation, nonce);
      };
      eq(s.tick({ quotaAvailable: true }), "stopped");
      eq(signal.aborted, true);
      eq(q.get(1)?.reason, emergency ? "emergency" : "manual");
      eq(q.get(1)?.hold, emergency ? "interrupted" : null);
    } finally {
      peer.close();
      q.close();
      db.close();
      Deno.removeSync(path);
    }
  }
});
Deno.test("管理通信の専用 DB と宛先を固定し、期限切れ・取得済みの要求を起動に使わない", async () => {
  const { db, binding, runtime, calls } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    throws(() => initializeChannel(db, binding));
    throws(() => channelExchange(channel, binding));
    initializeChannel(channel, binding);
    throws(() => initializeChannel(channel, binding));
    throws(() =>
      channelExchange(channel, { ...binding, lineage: crypto.randomUUID() })
    );
    const manager = new WorkspaceManager(db, runtime, binding);
    const poll = channelReceiver(channel, manager);
    const client = new ManagedSandbox(
      binding,
      channelExchange(channel, binding, 15),
    );
    eq(client.start("1/1", defaults).state, "unknown");
    eq(poll(), false);
    eq(calls.creates, 0);
    let frame!: Uint8Array;
    const capture = new ManagedSandbox(binding, (req) => {
      frame = req;
      return;
    });
    capture.start("1/1", defaults);
    const put = channel.prepare(
      "INSERT OR REPLACE INTO channel_frame VALUES(1,?,?,?,?,NULL)",
    );
    put.run("old", Date.now() - 1, frame, "waiting");
    eq(poll(), false);
    put.run("prior", Date.now() + 3000, frame, "claimed");
    eq(poll(), false);
    eq(client.start("2/1", defaults).state, "unknown");
    eq(channel.prepare("SELECT id FROM channel_frame").get()?.id, "prior");
    eq(calls.creates, 0);
    put.run("new", Date.now() + 3000, frame, "waiting");
    const abort = new AbortController();
    abort.abort();
    await serveChannel(channel, manager, abort.signal);
    eq(calls.creates, 0);
    eq(poll(), true);
    eq(poll(), false);
    eq(calls.creates, 1);
    eq(
      channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
      "answered",
    );
  } finally {
    channel.close();
    db.close();
  }
});
Deno.test("管理側の処理終了前にクライアントが離脱した場合、旧応答で次の照合を上書きしない", () => {
  const { db, binding, runtime, calls } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const poll = channelReceiver(
      channel,
      new WorkspaceManager(db, runtime, binding),
    );
    const put = channel.prepare(
      "INSERT OR REPLACE INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
    );
    const capture = new ManagedSandbox(binding, (req) => {
      put.run(crypto.randomUUID(), Date.now() + 3000, req);
      return;
    });
    const create = runtime.create;
    runtime.create = (id, p) => {
      const result = create(id, p);
      capture.inventory();
      return result;
    };
    capture.start("1/1", defaults);
    eq(poll(), true);
    eq(calls.creates, 1);
    eq(
      channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
      "waiting",
    );
    eq(poll(), true);
    eq(poll(), false);
    const response = channel.prepare("SELECT response FROM channel_frame")
      .get()!.response as Uint8Array;
    eq(JSON.parse(new TextDecoder().decode(response)).operation, "inventory");
    eq(calls.creates, 1);
  } finally {
    channel.close();
    db.close();
  }
});
Deno.test("管理台帳が異なる同名の世代で旧作業の削除を証明できず、再起動後も元の台帳だけを使う", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const a = setup(), b = setup();
  let q = new Queue(path);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const owner = new Worker(q, a.client());
    const job = owner.start()!;
    q.prepareStop(job, "saved", {
      stage: "blocked",
      reason: "interrupted",
      hold: "interrupted",
    });
    eq(b.client().start("1/1", defaults).state, "started");
    q.close();
    q = new Queue(path);
    const other = new Worker(q, b.client());
    eq(other.recover("1/1"), false);
    eq(b.calls.retires, 0);
    eq(a.active.size, 1);
    eq(b.active.size, 1);
    eq(q.occupied(), true);
    eq(q.release(job, "saved", q.stopPlan(job)!.next, "exited"), false);
    eq(new Worker(q, a.client()).recover("1/1"), true);
    eq(a.active.size, 0);
    eq(q.claim(), null);
    eq(b.client().retire("1/1").state, "retired");
    eq(other.start(), null);
    eq(new Worker(q, a.client()).start()?.issue, 2);
  } finally {
    q.close();
    a.db.close();
    b.db.close();
    Deno.removeSync(path);
  }
});

Deno.test("管理側で超過・経過時間逆行を記録し、応答消失と再起動後も同じ世代を再許可しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (const mode of ["time", "cpu", "network"]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const { db, runtime, client, binding, server, time } = setup(path);
    let current = db;
    try {
      const owner = client((frame, deadline) => {
        const response = server(frame, deadline);
        return JSON.parse(new TextDecoder().decode(frame)).operation ===
            "sample"
          ? undefined
          : response;
      });
      eq(owner.start("1/1", defaults).state, "started");
      const good = runtime.measure;
      client().sample("1/1");
      runtime.measure = (generation, nonce) => ({
        generation,
        nonce,
        network: mode === "network",
        usage: {
          ...usage,
          seconds: mode === "time" ? 1 : 7,
          cpu: mode === "cpu" ? defaults.cpu + 1 : 1,
        },
      });
      throws(() => owner.sample("1/1"));
      runtime.measure = good;
      db.close();
      current = new DatabaseSync(path);
      const restart = client(
        managementHandler(
          new WorkspaceManager(current, runtime, binding),
          time,
        ),
      );
      eq(restart.inventory().state, "unknown");
      throws(() => restart.sample("1/1"));
      eq(restart.start("1/2", defaults).state, "unknown");
      eq(restart.cleanupInventory("1/1").state, "active");
      eq(restart.retire("1/1").state, "retired");
      eq(restart.start("1/2", defaults).state, "started");
      eq(restart.sample("1/2").usage.seconds, 6);
    } finally {
      current.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("計測履歴のない旧世代は移行後に実行できず終了確認だけを許可", () => {
  const { db, runtime, binding, client, time } = setup();
  try {
    eq(client().start("9/1", defaults).state, "started");
    db.exec(
      "ALTER TABLE manager_slots DROP COLUMN elapsed;ALTER TABLE manager_slots DROP COLUMN restriction",
    );
    const manager = new WorkspaceManager(db, runtime, binding);
    const sandbox = client(managementHandler(manager, time));
    eq(sandbox.inventory().state, "unknown");
    throws(() => sandbox.sample("9/1"));
    eq(sandbox.retire("9/1").state, "retired");
    eq(sandbox.start("9/2", defaults).state, "started");
    eq(sandbox.sample("9/2").usage.seconds, 6);
  } finally {
    db.close();
  }
});

Deno.test("別の監視元で観測した通信違反の理由を再起動後の所有者にも伝え、停止と削除を確認", () => {
  const { db, runtime, binding, client, time, server } = setup();
  const q = new Queue();
  let exchange = server;
  try {
    q.receive(opened(1));
    const supervisor = new Supervisor(q, client((a, b) => exchange(a, b)));
    eq(supervisor.tick({ quotaAvailable: true }), "started");
    const signal = supervisor.worker.lifetime("1/1");
    const good = runtime.measure;
    runtime.measure = (generation, nonce) => ({
      generation,
      nonce,
      network: true,
      usage,
    });
    eq(client().sample("1/1").network, true);
    runtime.measure = good;
    exchange = managementHandler(
      new WorkspaceManager(db, runtime, binding),
      time,
    );
    eq(supervisor.tick({ quotaAvailable: true }), "stopped");
    eq(q.get(1)?.reason, "network not permitted");
    eq(signal.aborted, true);
    eq(client(exchange).inventory().state, "idle");
  } finally {
    db.close();
    q.close();
  }
});
Deno.test("構成の逸脱を観測した応答が消失しても、構成の復元や管理側再起動で実行を再許可しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, active, runtime, client, server, binding, time } = setup(path);
  let connection = db, exchange = server;
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const supervisor = new Supervisor(q, client((a, b) => exchange(a, b)));
    eq(supervisor.tick({ quotaAvailable: true }), "started");
    const lifetime = supervisor.worker.lifetime("1/1");
    active.get("1/1")!.uid++;
    const lost = client((a, b) => {
      server(a, b);
      return undefined;
    });
    eq(lost.inventory().state, "unknown");
    active.get("1/1")!.uid--;
    db.close();
    connection = new DatabaseSync(path);
    exchange = managementHandler(
      new WorkspaceManager(connection, runtime, binding),
      time,
    );
    eq(client(exchange).inventory().state, "unknown");
    throws(() => client(exchange).sample("1/1"));
    const retire = runtime.retire;
    runtime.retire = () => unknown;
    eq(supervisor.tick({ quotaAvailable: true }), "stopping");
    eq(lifetime.aborted, true);
    eq(q.get(2)?.attempt, 0);
    const reason = () =>
      q.dashboardJobs().find((job) => job.issue === 1)?.workspaceStop;
    eq(reason(), "profile");
    runtime.retire = retire;
    eq(supervisor.tick({ quotaAvailable: true }), "stopped");
    eq(q.get(1)?.reason, "workspace profile changed");
    eq(reason(), "profile");
    eq(supervisor.tick({ quotaAvailable: true }), "started");
    eq(q.workingJob()?.issue, 2);
  } finally {
    q.close();
    connection.close();
    Deno.removeSync(path);
  }
});
Deno.test("不完全な一覧でも既知の稼働を未作成として扱わず、終了済み世代の再出現を保持", () => {
  const { db, runtime, client, active } = setup();
  try {
    const control = client(), list = runtime.list;
    eq(control.start("1/1", defaults).state, "started");
    eq(control.retire("1/1").state, "retired");
    active.set("1/1", profile);
    runtime.list = () => Object.assign(list(), { complete: false });
    eq(control.inventory().state, "unknown");
    active.clear();
    runtime.list = list;
    eq(control.start("2/1", defaults).state, "unknown");
    eq(control.retire("1/1").state, "retired");
    runtime.create = () => unknown;
    eq(control.start("2/1", defaults).state, "unknown");
    active.set("2/1", profile);
    runtime.list = () => Object.assign(list(), { complete: false });
    eq(control.cleanupInventory("2/1").state, "unknown");
    active.clear();
    runtime.list = list;
    eq(control.retire("2/1").state, "unknown");
  } finally {
    db.close();
  }
});
Deno.test("別世代の再出現を記録したら現世代だけが一覧に戻っても作業を続けない", () => {
  const { db, client, active } = setup();
  try {
    const control = client();
    eq(control.start("1/1", defaults).state, "started");
    eq(control.retire("1/1").state, "retired");
    eq(control.start("2/1", defaults).state, "started");
    active.set("1/1", profile);
    eq(control.inventory().state, "unknown");
    active.delete("1/1");
    eq(control.inventory().state, "unknown");
    throws(() => control.sample("2/1"));
    eq(control.retire("2/1").state, "retired");
    eq(control.start("3/1", defaults).state, "unknown");
    eq(control.retire("1/1").state, "retired");
    eq(control.start("3/1", defaults).state, "started");
  } finally {
    db.close();
  }
});
Deno.test("構成履歴のない旧台帳は初回だけ移行し、従来の超過理由を消さず新規世代に引き継がない", () => {
  for (const exceeded of [false, true]) {
    const { db, runtime, binding, client, time } = setup();
    try {
      const current = client();
      eq(current.start("1/1", defaults).state, "started");
      const good = runtime.measure;
      if (exceeded) {
        runtime.measure = (generation, nonce) => ({
          generation,
          nonce,
          network: true,
          usage,
        });
      }
      current.sample("1/1");
      runtime.measure = good;
      db.exec("ALTER TABLE manager_slots DROP COLUMN profile_mismatch");
      const restart = () =>
        client(
          managementHandler(new WorkspaceManager(db, runtime, binding), time),
        );
      const migrated = restart();
      const state = migrated.inventory();
      eq(state.state, "unknown");
      eq(
        state.state === "unknown" ? state.denial?.reason : null,
        exceeded ? "network" : "legacy",
      );
      eq(migrated.retire("1/1").state, "retired");
      eq(migrated.start("2/1", defaults).state, "started");
      eq(restart().inventory().state, "active");
    } finally {
      db.close();
    }
  }
});
for (
  const fault of [
    "missing",
    "exception",
    "late",
    "nonce",
    "generation",
    "malformed",
    "inventory",
    "before",
  ]
) {
  for (const lostReply of [true, false]) {
    Deno.test(
      "未確定の計測を管理側が再起動後に正常値で上書きしない " + fault +
        " 応答消失=" + lostReply,
      () => {
        const { db, runtime, client, binding, clock, time, server } = setup();
        try {
          const control = client();
          eq(control.start("1/1", defaults).state, "started");
          const good = runtime.measure, list = runtime.list;
          runtime.measure = (generation, nonce) => {
            if (fault === "exception") throw Error("synthetic failure");
            if (fault === "missing") return unknown;
            if (fault === "late") clock.now += 5001;
            if (fault === "inventory") runtime.list = () => unknown;
            return {
              generation: fault === "generation" ? "2/1" : generation,
              nonce: fault === "nonce" ? "old" : nonce,
              network: false,
              usage: fault === "malformed" ? { ...usage, cpu: -1 } : usage,
            };
          };
          const lost = client((frame, expires) => {
            server(frame, expires);
            return undefined;
          });
          if (fault === "before") runtime.list = () => unknown;
          throws(() => (lostReply ? lost : control).sample("1/1"));
          runtime.measure = good;
          runtime.list = list;
          const other = client(
            managementHandler(new WorkspaceManager(db, runtime, binding), time),
          );
          eq(other.inventory().state, "unknown");
          throws(() => other.sample("1/1"));
          eq(control.permits(usage), false);
          eq(other.retire("1/1").state, "retired");
          eq(other.start("2/1", defaults).state, "started");
          eq(other.sample("2/1").generation, "2/1");
        } finally {
          db.close();
        }
      },
    );
  }
}
Deno.test("管理通信の計測中に要求が破棄された場合は古い正常値で実行を再許可しない", () => {
  const { db, binding, runtime, client } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const manager = new WorkspaceManager(db, runtime, binding);
    const poll = channelReceiver(channel, manager);
    const control = client();
    eq(control.start("1/1", defaults).state, "started");
    const capture = new ManagedSandbox(binding, (frame) => {
      channel.prepare(
        "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
      ).run("sample", Date.now() + 3000, frame);
      return;
    });
    const measure = runtime.measure;
    runtime.measure = (g, n) => {
      channel.exec("DELETE FROM channel_frame WHERE id='sample'");
      return measure(g, n);
    };
    throws(() => capture.sample("1/1"));
    eq(poll(), true);
    eq(control.inventory().state, "unknown");
    eq(control.retire("1/1").state, "retired");
  } finally {
    channel.close();
    db.close();
  }
});

Deno.test("再照合で計測バッファが再利用されても受領時点の値だけを保存する", () => {
  const { db, runtime, binding } = setup();
  try {
    const manager = new WorkspaceManager(db, runtime, binding);
    eq(manager.start("1/1").state, "started");
    const list = runtime.list;
    const reading = {
      generation: "1/1",
      nonce: "a",
      network: false,
      usage: { ...usage },
    };
    runtime.measure = () => {
      runtime.list = () => {
        reading.usage.seconds = 99;
        reading.network = true;
        return list();
      };
      return reading;
    };
    const sample = manager.sample("1/1", "a");
    eq(sample?.network, false);
    eq(sample?.usage.seconds, usage.seconds);
    eq(
      db.prepare("SELECT elapsed FROM manager_slots").get()?.elapsed,
      usage.seconds,
    );
  } finally {
    db.close();
  }
});

Deno.test("正常値の書き込み中に期限が切れたら確定を取り消し計測未確認のままにする", () => {
  const { db, runtime, binding } = setup();
  try {
    const manager = new WorkspaceManager(db, runtime, binding);
    eq(manager.start("1/1").state, "started");
    const current = () =>
      db.prepare("SELECT elapsed FROM manager_slots").get()?.elapsed !==
        usage.seconds;
    eq(manager.sample("1/1", "a", current), null);
    eq(
      db.prepare("SELECT measurement_pending FROM manager_slots").get()
        ?.measurement_pending,
      1,
    );
    eq(new WorkspaceManager(db, runtime, binding).sample("1/1", "b"), null);
  } finally {
    db.close();
  }
});

Deno.test("管理画面は停止の定型分類だけを返し診断文や保存先を含めない", () => {
  const q = new Queue();
  try {
    for (
      const [i, [reason, code]] of [
        ["network not permitted", "network"],
        ["resource limit exceeded", "resource"],
        ["resource policy unconfirmed", "measurement"],
        ["workspace deadline exceeded", "deadline"],
        ["role preparation timed out", "preparationTimeout"],
        ["role flow timed out", "executionTimeout"],
        ["role handoff unconfirmed", "dispatch"],
        ["role preparation unconfirmed", "preparation"],
        ["role execution unconfirmed", "execution"],
        ["role flow cancelled", "cancelled"],
        ["role evidence unconfirmed", "evidence"],
        ["invalid role assignment", "assignment"],
        ["independent checker required", "checker"],
        ["knowledge authorization unavailable", "knowledgeUnavailable"],
        ["knowledge authorization changed", "knowledgeChanged"],
        ["workspace checkpoint unconfirmed", "checkpoint"],
        ["workspace handoff unavailable", "handoff"],
        ["triage incomplete", "triage"],
        ["investigation incomplete", "investigation"],
        ["reproduction unconfirmed", "reproduction"],
        ["change unconfirmed", "change"],
        ["verification incomplete", "verification"],
        ["review incomplete", "review"],
        ["role sequence incomplete", "sequence"],
        ["invalid conflict receipt", "conflict"],
        ["invalid knowledge reference", "reference"],
        ["invalid decision request", "decision"],
        ["workspace owner unconfirmed", "ownership"],
        ["role handoff unconfirmed private-detail", undefined],
        ["constructor", undefined],
        ["role flow timed out private-detail", undefined],
        ["workspace ownership unconfirmed", "ownership"],
        ["workspace owner lost", "lost"],
        ["workspace owner lost private-detail", undefined],
      ].entries()
    ) {
      const issue = i + 1;
      q.receive(opened(issue));
      const job = q.claim()!;
      q.release(job, "private-checkpoint", {
        stage: "blocked",
        reason: reason!,
      });
      const jobs = q.dashboardJobs();
      eq(jobs.find((j) => j.issue === issue)?.workspaceStop, code);
      eq(JSON.stringify(jobs).includes("private-"), false);
    }
  } finally {
    q.close();
  }
});

Deno.test("管理応答の一時的な読取競合では同じ要求だけを再確認し、期限超過や他の障害は不明とする", () => {
  for (const fault of ["busy", "locked", "persistent", "other"]) {
    const { db, binding, runtime, calls } = setup();
    const channel = new DatabaseSync(":memory:");
    try {
      initializeChannel(channel, binding);
      const poll = channelReceiver(
        channel,
        new WorkspaceManager(db, runtime, binding),
      );
      const prepare = channel.prepare.bind(channel);
      let reads = 0, handled = false;
      channel.prepare = (sql) => {
        const stmt = prepare(sql);
        if (sql.startsWith("SELECT phase,response")) {
          const get = stmt.get.bind(stmt);
          stmt.get = new Proxy(get, {
            apply(_target, _this, args) {
              if (++reads === 1) handled = poll();
              if (reads === 1 || (fault === "persistent" && reads <= 100)) {
                throw Object.assign(Error("synthetic contention"), {
                  errcode: fault === "locked" ? 6 : fault === "other" ? 10 : 5,
                });
              }
              return get(...args);
            },
          });
        }
        return stmt;
      };
      const client = new ManagedSandbox(
        binding,
        channelExchange(channel, binding, fault === "persistent" ? 100 : 1000),
      );
      const started = client.start("1/1", defaults);
      eq(handled, true);
      eq(calls.creates, 1);
      eq(
        started.state,
        fault === "busy" || fault === "locked" ? "started" : "unknown",
      );
      if (fault !== "persistent") eq(reads, fault === "other" ? 1 : 2);
      eq(poll(), false);
    } finally {
      channel.close();
      db.close();
    }
  }
});

Deno.test("管理応答保存の実SQLite競合を解消後、作成をやり直さず応答だけを保存", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const channel = new DatabaseSync(path), peer = new DatabaseSync(path);
  const { db, binding, runtime, calls } = setup();
  try {
    initializeChannel(channel, binding);
    const poll = channelReceiver(
      channel,
      new WorkspaceManager(db, {
        ...runtime,
        create(generation, settings) {
          peer.exec("BEGIN IMMEDIATE");
          return runtime.create(generation, settings);
        },
      }, binding),
    );
    new ManagedSandbox(binding, (frame) => {
      channel.prepare(
        "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
      ).run("one", Date.now() + 2000, frame);
      return;
    }).start("1/1", defaults);
    throws(poll);
    eq(calls.creates, 1);
    eq(peer.prepare("SELECT phase FROM channel_frame").get()?.phase, "claimed");
    peer.exec("ROLLBACK");
    eq(poll(), true);
    eq(
      channel.prepare(
        "SELECT phase FROM channel_frame WHERE response IS NOT NULL",
      ).get()?.phase,
      "answered",
    );
    const response = channel.prepare("SELECT response FROM channel_frame").get()
      ?.response;
    if (!(response instanceof Uint8Array)) throw Error("Missing receipt");
    eq(JSON.parse(new TextDecoder().decode(response)).receipt.state, "unknown");
    eq(db.prepare("SELECT phase FROM manager_slots").get()?.phase, "creating");
    eq(poll(), false);
    eq(calls.creates, 1);
  } finally {
    peer.close();
    channel.close();
    db.close();
    Deno.removeSync(path);
  }
});

Deno.test("管理応答の保存競合では処理を再実行せず、元の要求だけに応答する", () => {
  for (const change of ["none", "deadline", "request", "cancelled", "id"]) {
    const { db, binding, runtime, calls } = setup();
    const channel = new DatabaseSync(":memory:");
    try {
      initializeChannel(channel, binding);
      const prepare = channel.prepare.bind(channel);
      let attempts = 0;
      channel.prepare = (sql) => {
        const stmt = prepare(sql);
        if (sql.includes("SET phase='answered'")) {
          const run = stmt.run.bind(stmt);
          stmt.run = new Proxy(run, {
            apply(_target, _this, args) {
              if (++attempts <= 2) {
                throw Object.assign(Error("busy"), { errcode: 5 });
              }
              return run(...args);
            },
          });
        }
        return stmt;
      };
      const poll = channelReceiver(
        channel,
        new WorkspaceManager(db, runtime, binding),
      );
      const capture = new ManagedSandbox(binding, (frame) => {
        prepare("INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)").run(
          "first",
          Date.now() + 2000,
          frame,
        );
        return;
      });
      capture.start("1/1", defaults);
      throws(poll);
      eq(calls.creates, 1);
      throws(poll);
      if (change === "deadline") {
        channel.exec("UPDATE channel_frame SET deadline=deadline+1");
      }
      if (change === "request") {
        channel.exec("UPDATE channel_frame SET request=x'7b7d'");
      }
      if (change === "cancelled") channel.exec("DELETE FROM channel_frame");
      if (change === "id") channel.exec("UPDATE channel_frame SET id='other'");
      poll();
      eq(
        prepare(
          "SELECT COUNT(*) AS n FROM channel_frame WHERE phase='answered' AND response IS NOT NULL",
        ).get()?.n,
        change === "none" ? 1 : 0,
      );
      eq(poll(), false);
      eq(calls.creates, 1);
    } finally {
      channel.close();
      db.close();
    }
  }
});
for (
  const scenario of [
    "release",
    "abort",
    "replaced",
    "expired",
    "persistent",
  ] as const
) {
  Deno.test(
    "管理通信の起動時に専用DBが排他中でも同一性と期限を再照合 " + scenario,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const peer = new DatabaseSync(path);
      const { db, binding, runtime, calls } = setup();
      const channel = new DatabaseSync(path);
      const stop = new AbortController();
      try {
        initializeChannel(peer, binding);
        new ManagedSandbox(binding, (frame) => {
          peer.prepare(
            "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
          ).run("one", Date.now() + 2500, frame);
          return;
        }).start("1/1", defaults);
        const manager = new WorkspaceManager(db, runtime, binding);
        peer.exec("BEGIN EXCLUSIVE");
        const outcome = serveChannel(channel, manager, stop.signal).then(
          () => "stopped",
          (e) => e.message,
        );
        eq(calls.creates, 0);
        if (scenario === "abort") stop.abort();
        if (scenario === "replaced") {
          peer.prepare("UPDATE channel_identity SET lineage=?").run(
            crypto.randomUUID(),
          );
        }
        if (scenario === "expired") {
          peer.prepare("UPDATE channel_frame SET deadline=?").run(
            Date.now() - 1,
          );
        }
        if (scenario !== "abort" && scenario !== "persistent") {
          peer.exec("COMMIT");
        }
        const timer = setTimeout(
          () => stop.abort(),
          scenario === "persistent" ? 8000 : 250,
        );
        try {
          eq(
            await outcome,
            scenario === "replaced"
              ? "Unexpected channel identity"
              : scenario === "persistent"
              ? "Channel attachment timed out"
              : "stopped",
          );
        } finally {
          clearTimeout(timer);
        }
        eq(calls.creates, scenario === "release" ? 1 : 0);
        eq(
          peer.prepare("SELECT phase FROM channel_frame").get()?.phase,
          scenario === "release" ? "answered" : "waiting",
        );
      } finally {
        stop.abort();
        if (peer.isTransaction) peer.exec("ROLLBACK");
        channel.close();
        peer.close();
        db.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("キュー側の管理対象記録を失った作業には旧担当の失効も環境の削除も要求しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), peer = new DatabaseSync(path);
  const { db, binding, runtime, client, calls } = setup();
  try {
    q.receive(opened(1));
    const job = new Worker(q, client()).start()!;
    runtime.revokeLostOwner = (generation) => {
      calls.revocations++;
      return { state: "lost", generation, accessRevoked: true };
    };
    peer.prepare("DELETE FROM managed_claims WHERE generation=?").run(key(job));
    const restarted = new Worker(q, client());
    eq(q.managerMatches(binding.lineage), true);
    eq(restarted.reconcileOrphan(key(job)), false);
    eq(calls.revocations, 0);
    eq(q.stopPlan(job), null);
    eq(q.requestMode("emergency"), true);
    eq(restarted.recover(key(job)), false);
    eq(calls.retires, 0);
    eq(q.occupied(), true);
  } finally {
    peer.close();
    q.close();
    db.close();
    Deno.removeSync(path);
  }
});

for (const fault of ["expired", "withdrawn", "created", "saving"]) {
  Deno.test(
    "起動待ちの失効を管理側でも照合し、再接続後は作成を繰り返さず終了証拠を待つ " +
      fault,
    () => {
      const { db, runtime, clock, time, binding, client, calls } = setup();
      const manager = new WorkspaceManager(db, runtime, binding);
      let waiting = true;
      const list = runtime.list, create = runtime.create;
      runtime.list = () => {
        const state = list();
        if (fault === "expired") clock.now += 5000;
        if (fault === "withdrawn") waiting = false;
        return state;
      };
      runtime.create = (...args) => {
        const started = create(...args);
        if (fault === "created") waiting = false;
        return started;
      };
      const pending = () => {
        if (
          fault === "saving" &&
          db.prepare("SELECT 1 FROM manager_slots WHERE phase='live'").get()
        ) waiting = false;
        return waiting;
      };
      try {
        const host = client(managementHandler(manager, time, pending));
        eq(host.start("71/1", defaults).state, "unknown");
        const created = fault === "created" || fault === "saving";
        eq(calls.creates, created ? 1 : 0);
        runtime.list = list;
        const restored = new WorkspaceManager(db, runtime, binding);
        eq(restored.inventory().state, created ? "unknown" : "idle");
        eq(restored.start("71/1").state, "unknown");
        eq(restored.start("72/1").state, "unknown");
        eq(calls.creates, created ? 1 : 0);
        const receipt = restored.retire("71/1");
        eq(
          receipt.state === "retired" && receipt.outcome,
          created ? "exited" : "never-started",
        );
        eq(restored.start("72/1").state, "started");
      } finally {
        db.close();
      }
    },
  );
}

for (const phase of ["time", "replacement"]) {
  Deno.test(
    "作成前の一覧確認中に待ち時間を超過、または要求内容が変わったら起動しない " +
      phase,
    () => {
      const { db, binding, runtime, calls, client, time } = setup();
      const channel = new DatabaseSync(":memory:");
      try {
        initializeChannel(channel, binding);
        const manager = new WorkspaceManager(db, runtime, binding);
        const poll = channelReceiver(channel, manager, time);
        const old = runtime.list;
        runtime.list = () => {
          if (phase === "replacement") {
            channel.exec("UPDATE channel_frame SET request=X'01'");
          } else {Atomics.wait(
              new Int32Array(new SharedArrayBuffer(4)),
              0,
              0,
              70,
            );}
          return old();
        };
        client((frame) => {
          channel.prepare(
            "INSERT INTO channel_frame VALUES(1,'fixture',?,?,'waiting',NULL)",
          ).run(time() + (phase === "time" ? 30 : 5000), frame);
          return undefined;
        }).start("22/1", defaults);
        eq(poll(), true);
        eq(calls.creates, 0);
        eq(
          channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
          "claimed",
        );
        eq(poll(), false);
      } finally {
        db.close();
        channel.close();
      }
    },
  );
}
for (const scenario of ["single", "partial", "multiple", "invalid"]) {
  Deno.test(
    "未登録環境の観測後は一覧が空に戻っても再起動で作業枠を解放しない " +
      scenario,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { db, binding, active, runtime, calls } = setup(path);
      let connection = db;
      try {
        let manager = new WorkspaceManager(db, runtime, binding);
        const own = scenario === "multiple";
        if (own) eq(manager.start("1/1").state, "started");
        const other = scenario === "invalid" ? "invalid" : "9/1";
        active.set(other, profile);
        const list = runtime.list;
        if (scenario === "partial") {
          runtime.list = () => ({ ...list(), complete: false });
        }
        eq(manager.inventory().state, "unknown");
        active.delete(other);
        runtime.list = list;
        db.close();
        connection = new DatabaseSync(path);
        manager = new WorkspaceManager(connection, runtime, binding);
        if (own) {
          eq(manager.inventory().state, "unknown");
          eq(manager.sample("1/1", "synthetic"), null);
          eq(manager.retire("1/1").state, "retired");
        }
        const idle = manager.inventory();
        eq(idle.state === "idle" && idle.ready, false);
        eq(manager.start("2/1").state, "unknown");
        eq(manager.fenceOrphan("9/1").state, "unknown");
        eq(manager.retire("9/1").state, "unknown");
        eq(calls.creates, Number(own));
        eq(calls.retires, Number(own));
        eq(calls.revocations, 0);
      } finally {
        connection.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("旧管理台帳の移行後、別接続が作成直前に検出した未登録環境を無視しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, binding, active, runtime, calls } = setup(path);
  const peer = new DatabaseSync(path);
  try {
    db.exec("ALTER TABLE manager_identity DROP COLUMN untracked");
    const a = new WorkspaceManager(db, runtime, binding);
    const b = new WorkspaceManager(peer, runtime, binding);
    let step = 0;
    eq(
      a.start("1/1", () => {
        if (++step === 2) {
          active.set("9/1", profile);
          eq(b.inventory().state, "unknown");
          active.clear();
        }
        return true;
      }).state,
      "unknown",
    );
    eq(calls.creates, 0);
    eq(a.retire("1/1").state, "retired");
    eq(b.start("2/1").state, "unknown");
  } finally {
    db.close();
    peer.close();
    Deno.removeSync(path);
  }
});
Deno.test("未登録環境の保留を監視記録に残し、別の接続にも識別子を渡さない", async () => {
  const { db, active, client, server, calls } = setup();
  const q = new Queue();
  try {
    active.set("918273/42", profile);
    for (const index of [1, 2]) {
      const host = client((frame, deadline) => {
        const reply = server(frame, deadline);
        eq(new TextDecoder().decode(reply).includes("918273"), false);
        return reply;
      });
      const controller = new AbortController();
      await monitorVerified(new Supervisor(q, host), {
        intervalMs: 1000,
        observationMs: 1000,
        observe: () => Promise.resolve({ quotaAvailable: true }),
        request: () => Promise.reject(Error("unexpected request")),
        quotaAvailable: () => true,
        record: () => {},
        signal: controller.signal,
      }, () => {
        controller.abort();
        return Promise.resolve();
      });
      const row = q.observations.report()?.find((r) => r.key === "worker");
      eq(row && "result" in row && row.result, "workspaceUntracked");
      eq(JSON.stringify(row).includes("918273"), false);
      eq(host.untrackedWorkspace, true);
      eq(host.start(index + "/1", defaults).state, "unknown");
      active.clear();
    }
    eq(calls.creates, 0);
    const other = q.observations.begin("github", 1000);
    throws(() => q.observations.finish(other, "workspaceUntracked"));
  } finally {
    db.close();
    q.close();
  }
});
for (const complete of [false, true]) {
  Deno.test(
    "同じ作業世代が一覧に二重に現れたら、管理側再起動後も実行を再許可しない complete=" +
      complete,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { db, binding, runtime, calls } = setup(path);
      let connection = db;
      try {
        const manager = new WorkspaceManager(db, runtime, binding);
        eq(manager.start("1/1").state, "started");
        const list = runtime.list;
        const item = { generation: "1/1", profile, accessRevoked: false };
        runtime.list = () => ({ complete, workspaces: [item, { ...item }] });
        eq(manager.inventory().state, "unknown");
        eq(manager.fenceOrphan("1/1").state, "unknown");
        eq(manager.retire("1/1").state, "unknown");
        eq(calls.retires, 0);
        eq(calls.revocations, 0);
        runtime.list = list;
        db.close();
        connection = new DatabaseSync(path);
        const reopened = new WorkspaceManager(connection, runtime, binding);
        eq(reopened.inventory().state, "unknown");
        eq(reopened.hasUntrackedWorkspace(), true);
        eq(reopened.sample("1/1", "fixture"), null);
        eq(reopened.retire("1/1").state, "retired");
        eq(reopened.start("2/1").state, "unknown");
        eq(calls.creates, 1);
        eq(calls.retires, 1);
      } finally {
        connection.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("未登録環境の記録が競合した後も、次の作業を始める前に保留を書き直す", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, binding, runtime, calls, active, client, time } = setup(path);
  const peer = new DatabaseSync(path);
  try {
    const manager = new WorkspaceManager(db, runtime, binding);
    const host = client(managementHandler(manager, time));
    db.exec("PRAGMA busy_timeout=0");
    peer.exec("BEGIN IMMEDIATE");
    active.set("9/1", profile);
    eq(host.inventory().state, "unknown");
    active.clear();
    peer.exec("ROLLBACK");
    eq(host.start("2/1", defaults).state, "unknown");
    eq(calls.creates, 0);
    eq(host.untrackedWorkspace, true);
    const fresh = new WorkspaceManager(peer, runtime, binding);
    eq(fresh.hasUntrackedWorkspace(), true);
    eq(fresh.start("2/1").state, "unknown");
    eq(calls.creates, 0);
  } finally {
    peer.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("管理側だけの巡回でも複数環境の保留を競合解消後に永続化し、処理を再実行しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { db, binding, runtime, calls, active } = setup(path);
  const peer = new DatabaseSync(path), channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const manager = new WorkspaceManager(db, runtime, binding);
    const poll = channelReceiver(channel, manager);
    eq(manager.start("1/1").state, "started");
    db.exec("PRAGMA busy_timeout=0");
    peer.exec("BEGIN IMMEDIATE");
    active.set("9/1", profile);
    throws(() => manager.inventory());
    eq(manager.hasUntrackedWorkspace(), true);
    throws(poll);
    peer.exec("ROLLBACK");
    active.delete("9/1");
    let reads = 0;
    const list = runtime.list;
    runtime.list = () => {
      reads++;
      return list();
    };
    eq(poll(), false);
    eq(reads, 0);
    const fresh = new WorkspaceManager(peer, runtime, binding);
    eq(fresh.hasUntrackedWorkspace(), true);
    eq(fresh.inventory().state, "unknown");
    eq(calls.creates, 1);
    eq(calls.retires, 0);
    eq(calls.revocations, 0);
  } finally {
    channel.close();
    peer.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("通信台帳の保留は管理先の一致と管理台帳への記録完了まで消さない", () => {
  const { db, runtime, calls, binding } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const attach = () =>
      channelReceiver(channel, new WorkspaceManager(db, runtime, binding));
    const first = attach();
    eq(first(), false);
    channel.prepare("INSERT INTO channel_inventory_hold VALUES(1,?)").run(
      crypto.randomUUID(),
    );
    const wrong = attach();
    throws(wrong);
    eq(
      db.prepare("SELECT untracked FROM manager_identity").get()?.untracked,
      0,
    );
    eq(
      channel.prepare("UPDATE channel_inventory_hold SET lineage=?").run(
        binding.lineage,
      ).changes,
      1,
    );
    db.exec(
      "CREATE TRIGGER refuse_hold BEFORE UPDATE ON manager_identity BEGIN SELECT RAISE(IGNORE); END",
    );
    throws(attach());
    eq(
      channel.prepare("SELECT lineage FROM channel_inventory_hold").get()
        ?.lineage,
      binding.lineage,
    );
    db.exec("DROP TRIGGER refuse_hold");
    channel.exec(
      "CREATE TRIGGER refuse_ack BEFORE DELETE ON channel_inventory_hold BEGIN SELECT RAISE(ABORT,'fixture'); END",
    );
    throws(attach());
    eq(
      db.prepare("SELECT untracked FROM manager_identity").get()?.untracked,
      1,
    );
    eq(
      channel.prepare("SELECT lineage FROM channel_inventory_hold").get()
        ?.lineage,
      binding.lineage,
    );
    channel.exec("DROP TRIGGER refuse_ack");
    eq(attach()(), false);
    eq(
      channel.prepare("SELECT 1 FROM channel_inventory_hold").get(),
      undefined,
    );
    eq(calls.creates + calls.retires + calls.revocations, 0);
  } finally {
    channel.close();
    db.close();
  }
});
for (const first of ["manager", "channel"]) {
  Deno.test(
    "管理台帳と通信台帳の同時競合で先に復旧した側に保留を保存 " + first,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" }),
        wire = Deno.makeTempFileSync({ dir: ".test" });
      const { db, runtime, calls, binding, client, time, active } = setup(path);
      const channel = new DatabaseSync(wire),
        a = new DatabaseSync(path),
        b = new DatabaseSync(wire);
      try {
        initializeChannel(channel, binding);
        db.exec("PRAGMA busy_timeout=0");
        const manager = new WorkspaceManager(db, runtime, binding);
        const poll = channelReceiver(channel, manager, time);
        const list = runtime.list;
        let reads = 0;
        runtime.list = () => {
          reads++;
          a.exec("BEGIN IMMEDIATE");
          b.exec("BEGIN IMMEDIATE");
          return list();
        };
        active.set("9/1", profile);
        client((frame, deadline) => {
          channel.prepare(
            "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
          ).run("busy", deadline, frame);
          return;
        }).inventory();
        throws(poll);
        eq(manager.inventoryHoldPending, true);
        if (first === "manager") {
          a.exec("ROLLBACK");
          throws(poll);
          eq(
            a.prepare("SELECT untracked FROM manager_identity").get()
              ?.untracked,
            1,
          );
          b.exec("ROLLBACK");
          eq(poll(), true);
        } else {
          b.exec("ROLLBACK");
          eq(poll(), true);
          eq(
            b.prepare("SELECT lineage FROM channel_inventory_hold").get()
              ?.lineage,
            binding.lineage,
          );
          a.exec("ROLLBACK");
        }
        eq(poll(), false);
        eq(manager.inventoryHoldPending, false);
        eq(
          a.prepare("SELECT untracked FROM manager_identity").get()?.untracked,
          1,
        );
        eq(b.prepare("SELECT 1 FROM channel_inventory_hold").get(), undefined);
        eq(reads, 1);
        eq(calls.creates + calls.retires + calls.revocations, 0);
      } finally {
        a.close();
        b.close();
        channel.close();
        db.close();
        Deno.removeSync(path);
        Deno.removeSync(wire);
      }
    },
  );
}
for (const first of ["manager", "channel", "neither"] as const) {
  Deno.test(
    "管理側の終了要求後も未登録環境の保留だけを保存し、保存不能を報告 " + first,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" }),
        wire = Deno.makeTempFileSync({ dir: ".test" });
      const { db, runtime, calls, binding, active } = setup(path);
      const channel = new DatabaseSync(wire),
        a = new DatabaseSync(path),
        b = new DatabaseSync(wire);
      const stop = new AbortController();
      let release: ReturnType<typeof setTimeout> | undefined;
      try {
        initializeChannel(channel, binding);
        db.exec("PRAGMA busy_timeout=0");
        const manager = new WorkspaceManager(db, runtime, binding);
        active.set("9/1", profile);
        let reads = 0;
        const list = runtime.list;
        runtime.list = () => {
          reads++;
          a.exec("BEGIN IMMEDIATE");
          b.exec("BEGIN IMMEDIATE");
          stop.abort();
          if (first !== "neither") {
            release = setTimeout(
              () => (first === "manager" ? a : b).exec("ROLLBACK"),
              80,
            );
          }
          return list();
        };
        new ManagedSandbox(binding, (frame, deadline) => {
          channel.prepare(
            "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
          ).run("old", deadline, frame);
          return;
        }).inventory();
        const status = await serveChannel(channel, manager, stop.signal).then(
          () => "ok",
          (e) => e.message,
        );
        eq(reads, 1);
        eq(calls.creates + calls.retires + calls.revocations, 0);
        eq(
          channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
          "claimed",
        );
        if (first === "neither") {
          eq(status, "Manager stopped with an unsaved inventory hold");
          eq(manager.inventoryHoldPending, true);
          return;
        }
        eq(status, "ok");
        if (first === "manager") {
          eq(
            a.prepare("SELECT untracked FROM manager_identity").get()
              ?.untracked,
            1,
          );
        } else {eq(
            b.prepare("SELECT lineage FROM channel_inventory_hold").get()
              ?.lineage,
            binding.lineage,
          );}
        for (const peer of [a, b]) {
          if (peer.isTransaction) peer.exec("ROLLBACK");
        }
        active.clear();
        const fresh = new WorkspaceManager(a, runtime, binding);
        eq(channelReceiver(b, fresh)(), false);
        eq(fresh.hasUntrackedWorkspace(), true);
        eq(reads, 1);
        eq(b.prepare("SELECT 1 FROM channel_inventory_hold").get(), undefined);
      } finally {
        clearTimeout(release);
        a.close();
        b.close();
        channel.close();
        db.close();
        Deno.removeSync(path);
        Deno.removeSync(wire);
      }
    },
  );
}
Deno.test("接続後に通信台帳の管理先が変われば旧担当は送信・取得・作業開始をしない", () => {
  const { db, binding, runtime, calls, client, time } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const poll = channelReceiver(
      channel,
      new WorkspaceManager(db, runtime, binding),
      time,
    );
    const exchange = channelExchange(channel, binding, 10);
    const replace = channel.prepare("UPDATE channel_identity SET lineage=?");
    replace.run(crypto.randomUUID());
    const before = channel.prepare("SELECT total_changes() AS n").get()?.n;
    eq(exchange(new Uint8Array([1]), Date.now() + 500), undefined);
    eq(channel.prepare("SELECT total_changes() AS n").get()?.n, before);
    client((frame, deadline) => {
      channel.prepare(
        "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
      ).run("held", deadline, frame);
      return;
    }).start("1/1", defaults);
    throws(poll);
    eq(calls.creates, 0);
    eq(
      channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
      "waiting",
    );
    replace.run(binding.lineage);
    eq(poll(), true);
    eq(calls.creates, 1);
  } finally {
    channel.close();
    db.close();
  }
});
Deno.test("通信先が環境一覧の確認中に変われば許可も応答も残さない", () => {
  const { db, binding, runtime, calls, client, time } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const poll = channelReceiver(
      channel,
      new WorkspaceManager(db, runtime, binding),
      time,
    );
    const list = runtime.list;
    runtime.list = () => {
      channel.prepare("UPDATE channel_identity SET lineage=?").run(
        crypto.randomUUID(),
      );
      return list();
    };
    client((frame, deadline) => {
      channel.prepare(
        "INSERT INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
      ).run("held", deadline, frame);
      return;
    }).start("1/1", defaults);
    eq(poll(), true);
    eq(calls.creates, 0);
    eq(
      channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
      "claimed",
    );
    throws(poll);
    eq(calls.creates, 0);
  } finally {
    channel.close();
    db.close();
  }
});
Deno.test("送信後に管理先が変わった応答は取得せず他の管理先の通信枠も消さない", () => {
  const { db, binding } = setup();
  const channel = new DatabaseSync(":memory:");
  try {
    initializeChannel(channel, binding);
    const exchange = channelExchange(channel, binding, 500);
    channel.exec(`CREATE TRIGGER replaced AFTER INSERT ON channel_frame BEGIN
      UPDATE channel_frame SET phase='answered',response=x'01' WHERE slot=1;
      UPDATE channel_identity SET lineage='replacement' WHERE id=1;
    END`);
    eq(exchange(new Uint8Array([1]), Date.now() + 1000), undefined);
    eq(
      channel.prepare("SELECT phase FROM channel_frame").get()?.phase,
      "answered",
    );
  } finally {
    channel.close();
    db.close();
  }
});
Deno.test("同じ項目を複数指定した管理要求から作業環境を作成しない", () => {
  const { client, db, calls, server } = setup();
  try {
    const wire = client((frame, deadline) => {
      const text = new TextDecoder().decode(frame);
      return server(
        new TextEncoder().encode('{"generation":"3/2",' + text.slice(1)),
        deadline,
      );
    });
    eq(wire.start("1/1", defaults).state, "unknown");
    eq(calls.creates, 0);
  } finally {
    db.close();
  }
});
for (const failure of ["before", "provider", "ack"] as const) {
  Deno.test(
    "通信経由の一覧の保留は記録拒否で照会せず、一時エラー後は再利用できる " +
      failure,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { db, binding, runtime, calls, client, time } = setup();
      const channel = new DatabaseSync(path), peer = new DatabaseSync(path);
      try {
        initializeChannel(channel, binding);
        const manager = new WorkspaceManager(db, runtime, binding);
        const poll = channelReceiver(channel, manager, time);
        const list = runtime.list;
        let reads = 0;
        runtime.list = () => {
          reads++;
          eq(
            peer.prepare("SELECT lineage FROM channel_inventory_hold").get()
              ?.lineage,
            binding.lineage,
          );
          if (reads === 1 && failure === "provider") {
            throw Error("Provider unavailable");
          }
          if (reads === 1 && failure === "ack") peer.exec("BEGIN IMMEDIATE");
          return list();
        };
        const submit = () =>
          client((frame, deadline) => {
            channel.prepare(
              "INSERT OR REPLACE INTO channel_frame VALUES(1,?,?,?,'waiting',NULL)",
            ).run(crypto.randomUUID(), deadline, frame);
            return;
          }).inventory();
        if (failure === "before") {
          channel.exec(
            "CREATE TRIGGER deny BEFORE INSERT ON channel_inventory_hold BEGIN SELECT RAISE(IGNORE); END",
          );
        }
        submit();
        if (failure === "ack") {
          throws(poll);
          peer.exec("ROLLBACK");
          eq(poll(), true);
        } else eq(poll(), true);
        eq(reads, failure === "before" ? 0 : 1);
        channel.exec("DROP TRIGGER IF EXISTS deny");
        submit();
        eq(poll(), true);
        eq(manager.hasUntrackedWorkspace(), false);
        eq(
          peer.prepare("SELECT 1 FROM channel_inventory_hold").get(),
          undefined,
        );
        const result = channel.prepare("SELECT response FROM channel_frame")
          .get()?.response;
        if (!(result instanceof Uint8Array)) {
          throw Error("Expected idle confirmation");
        }
        eq(JSON.parse(new TextDecoder().decode(result)).receipt.ready, true);
        eq(calls.creates + calls.retires + calls.revocations, 0);
      } finally {
        peer.close();
        channel.close();
        db.close();
        Deno.removeSync(path);
      }
    },
  );
}
