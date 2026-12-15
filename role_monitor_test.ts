import { fake } from "./testing/role_fixture.ts";
import { contractProvider } from "./contract_provider.ts";
import { ContractQuota, type Entitlement } from "./contract_quota.ts";
import { Queue, REPO } from "./queue.ts";
import type { RoleDriver } from "./role_flow.ts";
import { monitorRoles } from "./role_monitor.ts";
import { Supervisor } from "./supervisor.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

type Options = Parameters<typeof monitorRoles>[1];
function setup(path = ":memory:") {
  const q = new Queue(path),
    host = new MockGVisor(),
    supervisor = new Supervisor(q, host);
  const stop = new AbortController();
  const updatedAt = "2026-12-01T00:00:00Z";
  const state = {
    issue: 1,
    state: "open",
    assigned: false,
    updatedAt,
  } as const;
  q.github.observe({ ...state, delivery: "start", action: "opened" });
  q.github.confirm(1, 1, "normal", { ...state, author: "User" });
  const reports: string[] = [];
  const options: Options = {
    contract: {
      contract: "approved",
      unit: "included",
      maxAgeMs: 5000,
      read: (n) => Promise.resolve(entitlement(n, 5000)),
    },
    preparationMs: 1000,
    observationMs: 500,
    intervalMs: 2,
    signal: stop.signal,
    observe: () => Promise.resolve({ quotaAvailable: true }),
    quotaAvailable: () => true,
    request: () =>
      Promise.resolve(Response.json({
        number: 1,
        repository_url: "https://api.github.com/repos/" + REPO,
        state: "open",
        assignees: [],
        updated_at: updatedAt,
      })),
    record: (state) => reports.push(state),
    prepare: () => new Promise(() => {}),
  };
  let opened = 0;
  const driver: Omit<RoleDriver, "signal"> = {
    actors: { triage: 1, investigate: 2, implement: 3, verify: 4, review: 4 },
    cwd: "/work",
    report: "synthetic",
    checkpoint: "saved",
    quotaAvailable: () => true,
    open() {
      opened++;
      throw Error("Unexpected launch");
    },
    inspect: () => Promise.resolve(null),
  };
  return {
    q,
    host,
    supervisor,
    stop,
    reports,
    options,
    driver,
    opened: () => opened,
  };
}

for (const scenario of ["late", "monitor", "service", "peer", "emergency"]) {
  Deno.test(
    "準備の応答待ちでも監視を続け後着した担当を起動しない " + scenario,
    async () => {
      const { q, host, supervisor, stop, options, driver, opened, reports } =
        setup();
      const pending = Promise.withResolvers<typeof driver>();
      let available = true, waits = 0;
      let lifetime!: AbortSignal;
      options.quotaAvailable = () => available;
      options.prepare = (_, signal) => {
        lifetime = signal;
        return pending.promise;
      };
      try {
        await monitorRoles(supervisor, options, async () => {
          if (++waits === 1) {
            eq(q.get(1)?.stage, "working");
            switch (scenario) {
              case "late":
                available = false;
                pending.resolve(driver);
                break;
              case "monitor":
                available = false;
                break;
              case "service":
                host.confirm = false;
                stop.abort();
                break;
              case "emergency":
                q.requestMode("emergency");
                break;
              case "peer":
                q.requestMode("emergency");
                eq(new Worker(q, host).recover("1/1"), true);
                break;
            }
          } else {
            eq(lifetime.aborted, true);
            stop.abort();
          }
          await Promise.resolve();
        });
        eq(lifetime.aborted, true);
        pending.resolve(driver);
        await Promise.resolve();
        eq(opened(), 0);
        eq(q.get(1)?.attempt, 1);
        eq(reports[0], "started");
        if (scenario === "service") {
          eq(q.occupied(), true);
          host.confirm = true;
          eq(supervisor.recoverPending(), "stopped");
        }
        eq(
          q.get(1)?.hold,
          ["late", "monitor"].includes(scenario) ? "quota" : "interrupted",
        );
      } finally {
        q.close();
      }
    },
  );
}

for (const scenario of ["timeout", "failed", "unconfirmed"]) {
  Deno.test(
    "準備期限・準備障害は保留し、GitHub 照合が失敗したら準備も始めない " +
      scenario,
    async () => {
      const { q, supervisor, stop, options, opened } = setup();
      options.preparationMs = 15;
      let starts = 0;
      options.prepare = () => {
        starts++;
        if (scenario === "failed") throw Error("private detail");
        return new Promise(() => {});
      };
      if (scenario === "unconfirmed") {
        options.request = () => Promise.reject(Error("unavailable"));
      }
      try {
        await monitorRoles(supervisor, options, async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          stop.abort();
        });
        eq(opened(), 0);
        eq(starts, scenario === "unconfirmed" ? 0 : 1);
        eq(q.get(1)?.stage, scenario === "unconfirmed" ? "queued" : "blocked");
        eq(q.get(1)?.hold, scenario === "timeout" ? "interrupted" : null);
        eq(JSON.stringify(q.history()).includes("private detail"), false);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("監視間隔より短い管理側の上限も準備中から適用し、後着した設定で起動しない", async () => {
  const { q, host, supervisor, options, stop, driver, opened } = setup();
  Object.assign(host, {
    limits: { cpu: 1, memoryMiB: 128, diskMiB: 128, seconds: 0.08 },
  });
  let cancelled = false, observed = "";
  options.prepare = (_, signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        cancelled = true;
        resolve(driver);
      }, { once: true });
    });
  try {
    await monitorRoles(supervisor, options, async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      observed = [
        cancelled,
        q.get(1)?.stage,
        q.get(1)?.hold,
        !!host.active,
        opened(),
      ].join(",");
      stop.abort();
    });
    eq(observed, "true,blocked,interrupted,false,0");
  } finally {
    q.close();
  }
});

function entitlement(nonce: string, ms = 1000): Entitlement {
  const now = Date.now();
  return {
    nonce,
    contract: "approved",
    asOf: now,
    expires: now + ms,
    remaining: 1,
    paidFallback: false,
    unit: "included",
    active: true,
  };
}
Deno.test("契約枠は独立照合した有効な残量だけを許可し、再起動・欠測・別契約・従量課金への切替では禁止", async () => {
  for (
    const edit of [
      { active: false },
      { paidFallback: true },
      { remaining: 0 },
      { remaining: NaN },
      { expires: 0 },
      { asOf: Date.now() + 60000 },
      { nonce: "stale" },
      { contract: "other" },
      { unit: "paid" },
    ]
  ) {
    let valid = true;
    const gate = new ContractQuota({
      contract: "approved",
      unit: "included",
      maxAgeMs: 5000,
      read: (nonce) =>
        Promise.resolve({ ...entitlement(nonce), ...valid ? {} : edit }),
    });
    const signal = new AbortController().signal;
    eq(gate.available(), false);
    await gate.refresh(signal);
    eq(gate.available(), true);
    valid = false;
    await gate.refresh(signal);
    eq(gate.available(), false);
  }
});
Deno.test("有効期限後は遅着した残量で次の世代の着手を許可しない", async () => {
  const read = Promise.withResolvers<Entitlement>();
  let first = "", count = 0;
  const gate = new ContractQuota({
    contract: "approved",
    unit: "included",
    maxAgeMs: 5000,
    read: (nonce) => {
      if (++count === 1) {
        first = nonce;
        return read.promise;
      }
      return Promise.resolve({ ...entitlement(nonce), remaining: 0 });
    },
  });
  const signal = new AbortController().signal;
  const old = gate.refresh(signal);
  await gate.refresh(signal);
  read.resolve(entitlement(first));
  await old;
  eq(gate.available(), false);
});
Deno.test("準備中に契約枠の証拠が失効したら、次の監視を待たず停止して保存する", async () => {
  const { q, options, supervisor, stop, opened, host } = setup();
  options.contract = {
    contract: "approved",
    unit: "included",
    maxAgeMs: 5000,
    read: (n) => Promise.resolve(entitlement(n, 150)),
  };
  options.intervalMs = 10000;
  options.preparationMs = 3000;
  let interrupted = false;
  options.prepare = (_, signal) =>
    new Promise(() => {
      signal.addEventListener("abort", () => {
        interrupted = true;
        stop.abort();
      }, { once: true });
    });
  const watchdog = setTimeout(() => stop.abort(), 2000);
  try {
    await monitorRoles(supervisor, options);
    eq(interrupted, true);
    eq(opened(), 0);
    eq(host.active, undefined);
    eq(q.get(1)?.hold, "quota");
    eq(q.get(1)?.checkpoint, "1/1");
  } finally {
    clearTimeout(watchdog);
    q.close();
  }
});

Deno.test("枠切れを確認したら別の観測が応答しなくても直ちに同じ作業だけを止める", async () => {
  const { q, options, supervisor, stop, host } = setup();
  let reads = 0, observations = 0, aborted = false;
  options.observationMs = 5000;
  options.preparationMs = 5000;
  options.observe = () =>
    ++observations === 1
      ? Promise.resolve({ quotaAvailable: true })
      : new Promise(() => {});
  options.contract = {
    contract: "approved",
    unit: "included",
    maxAgeMs: 10000,
    read: (n) =>
      Promise.resolve({
        ...entitlement(n, 10000),
        remaining: ++reads === 1 ? 10 : 0,
      }),
  };
  options.prepare = (_, signal) =>
    new Promise(() =>
      signal.addEventListener("abort", () => {
        aborted = true;
        stop.abort();
      }, { once: true })
    );
  const timer = setTimeout(() => stop.abort(), 700);
  try {
    await monitorRoles(supervisor, options);
    eq(aborted, true);
    eq(host.active, undefined);
    eq(q.get(1)?.hold, "quota");
    eq(reads, 2);
  } finally {
    clearTimeout(timer);
    q.close();
  }
});
Deno.test("枠切れより古い残量や同時刻の矛盾する残量は復活の証拠にならない", async () => {
  const at = Date.now() - 100;
  let asOf = at, remaining = 0;
  const gate = new ContractQuota({
    contract: "approved",
    unit: "included",
    maxAgeMs: 5000,
    read: (n) => Promise.resolve({ ...entitlement(n), asOf, remaining }),
  });
  const signal = new AbortController().signal;
  eq(await gate.refresh(signal), false);
  remaining = 10;
  asOf = at - 1;
  eq(await gate.refresh(signal), false);
  asOf = at;
  eq(await gate.refresh(signal), false);
  asOf++;
  eq(await gate.refresh(signal), true);
});

Deno.test("古い利用枠は別監視の枠切れと再起動を越えて有効にならず、契約ごとに証拠を分ける", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const second = new Queue(path);
  const time = Date.now() - 500;
  const make = (
    owner: Queue,
    asOf: number,
    remaining: number,
    contract = "approved",
  ) =>
    new Supervisor(owner, new MockGVisor()).contractQuota({
      contract,
      unit: "included",
      maxAgeMs: 10000,
      read: (nonce) =>
        Promise.resolve({
          ...entitlement(nonce, 10000),
          contract,
          asOf,
          remaining,
        }),
    });
  const signal = new AbortController().signal;
  try {
    const a = make(q, time, 3);
    eq(await a.refresh(signal), true);
    eq(await make(second, time + 1, 0).refresh(signal), false);
    eq(a.available(), false);
    q.close();
    q = new Queue(path);
    eq(await make(q, time, 2).refresh(signal), false);
    eq(await make(q, time + 1, 2).refresh(signal), false);
    eq(await make(q, time, 2, "different").refresh(signal), true);
    eq(await make(q, time + 2, 2).refresh(signal), true);
    eq(await make(second, time + 2, 0).refresh(signal), false);
    eq(await make(q, time + 2, 2).refresh(signal), false);
  } finally {
    q.close();
    second.close();
    Deno.removeSync(path);
  }
});
for (const missing of [true, false]) {
  Deno.test(
    "契約確認元が未設定・無効なら従来の残量が正でも起動や保留解除をせず監視を続ける " +
      missing,
    async () => {
      const { q, supervisor, options, stop, host, reports } = setup();
      if (missing) Reflect.deleteProperty(options, "contract");
      else options.contract = { ...options.contract, unit: "" };
      if (!missing) {
        const job = q.claim()!;
        q.release(job, "fixture", {
          stage: "blocked",
          reason: "contract quota exhausted",
          hold: "quota",
        });
        options.observe = () =>
          Promise.resolve({
            quotaAvailable: true,
            restored: {
              issue: 1,
              attempt: job.attempt,
              changeId: "fixture-restored",
            },
          });
      }
      let calls = 0;
      options.request = () => {
        calls++;
        throw Error("Unexpected issue read");
      };
      try {
        await monitorRoles(supervisor, options, () => {
          stop.abort();
          return Promise.resolve();
        });
        eq(calls, 0);
        eq(q.get(1)?.attempt, missing ? 0 : 1);
        eq(q.get(1)?.hold, missing ? null : "quota");
        eq(host.active, undefined);
        eq(reports[0], "quota");
      } finally {
        q.close();
      }
    },
  );
}
Deno.test("別担当が契約枠失効を記録したら準備中でも監視の次周期を待たず停止する", async () => {
  const { q, supervisor, options, stop, host } = setup();
  options.intervalMs = 10000;
  options.preparationMs = 5000;
  const peer = supervisor.contractQuota({
    ...options.contract,
    read: (n) => Promise.resolve({ ...entitlement(n), paidFallback: true }),
  });
  options.prepare = (_, signal) =>
    new Promise(() => {
      signal.addEventListener("abort", () => stop.abort(), { once: true });
      void peer.refresh(new AbortController().signal);
    });
  const timer = setTimeout(() => stop.abort(), 1500);
  try {
    await monitorRoles(supervisor, options);
    eq(q.get(1)?.hold, "quota");
    eq(host.active, undefined);
  } finally {
    clearTimeout(timer);
    q.close();
  }
});
Deno.test("同じ観測時刻の短い契約期限を別接続の長い応答や再起動で延長しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const a = new Queue(path), b = new Queue(path);
  const scope = { contract: "approved", unit: "included" };
  const asOf = Date.now() - 1000;
  const gate = (q: Queue, age: number) =>
    new Supervisor(q, new MockGVisor()).contractQuota({
      ...scope,
      maxAgeMs: age,
      read: (nonce) => Promise.resolve({ ...entitlement(nonce, 30000), asOf }),
    });
  const signal = new AbortController().signal;
  try {
    const first = gate(a, 10000);
    eq(await first.refresh(signal), true);
    eq(await gate(b, 500).refresh(signal), false);
    eq(first.available(), false);
    eq(await first.refresh(signal), false);
    eq(a.contracts.report(scope)?.expires, asOf + 500);
    const restarted = new Queue(path);
    try {
      eq(await gate(restarted, 20000).refresh(signal), false);
    } finally {
      restarted.close();
    }
  } finally {
    a.close();
    b.close();
    Deno.removeSync(path);
  }
});

for (const phase of ["quota", "prepare", "ownership"]) {
  Deno.test(
    "同期処理で準備期限を過ぎたら同じイベントループ内でも担当を起動しない " +
      phase,
    async () => {
      const { q, supervisor, options, stop, driver, opened, host } = setup();
      options.preparationMs = 40;
      let stalled = false, preparations = 0;
      const stall = () => {
        stalled = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
      };
      options.quotaAvailable = () => {
        if (phase === "quota" && !stalled && q.workingJob()) stall();
        return true;
      };
      options.prepare = () => {
        preparations++;
        if (phase === "prepare") stall();
        if (phase === "ownership") {
          const owns = supervisor.worker.owns.bind(supervisor.worker);
          supervisor.worker.owns = (id) => {
            if (!stalled) stall();
            return owns(id);
          };
        }
        return Promise.resolve(driver);
      };
      try {
        await monitorRoles(supervisor, options, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          stop.abort();
        });
        eq(stalled, true);
        eq(preparations, phase === "quota" ? 0 : 1);
        eq(opened(), 0);
        eq(q.get(1)?.hold, "interrupted");
        eq(q.get(1)?.reason, "role preparation timed out");
        eq(host.active, undefined);
      } finally {
        q.close();
      }
    },
  );
}

for (const phase of ["quota", "preparing", "unconfirmed"]) {
  Deno.test(
    "緊急停止直後に監視が終わっても所有する世代の終了確認を開始する " + phase,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { q, supervisor, host, stop, options, opened } = setup(path);
      let prepared = 0;
      const emergency = () => {
        const peer = new Queue(path);
        try {
          eq(peer.requestMode("emergency"), true);
        } finally {
          peer.close();
        }
      };
      options.quotaAvailable = () => {
        if (phase === "quota" && q.workingJob()) emergency();
        return true;
      };
      options.prepare = () => {
        prepared++;
        return new Promise(() => {});
      };
      try {
        await monitorRoles(supervisor, options, () => {
          if (phase !== "quota") emergency();
          if (phase === "unconfirmed") host.confirm = false;
          stop.abort();
          return Promise.resolve();
        });
        eq(prepared, phase === "quota" ? 0 : 1);
        eq(opened(), 0);
        eq(q.mode(), "emergency");
        if (phase === "unconfirmed") {
          eq(q.get(1)?.stage, "working");
          const plan = q.stopPlan(q.get(1)!);
          eq(plan?.next.stage === "blocked" && plan.next.hold, "interrupted");
          eq(q.requestMode("running"), false);
          host.confirm = true;
          const reopened = new Queue(path);
          try {
            eq(new Worker(reopened, host).recover("1/1"), true);
            eq(reopened.mode(), "emergency");
          } finally {
            reopened.close();
          }
        }
        eq(host.active, undefined);
        eq(q.get(1)?.hold, "interrupted");
        eq(q.get(1)?.reason, "emergency");
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("共有台帳の同期読取中に短縮期限を過ぎた場合は直後の起動を許可しない", async () => {
  const { q, supervisor, options } = setup();
  try {
    const gate = supervisor.contractQuota(options.contract);
    eq(await gate.refresh(options.signal), true);
    const read = q.contracts.bound.bind(q.contracts);
    q.contracts.bound = (scope, at, epoch) => {
      const until = Date.now() + 40;
      eq(q.contracts.accept(scope, at, "positive", until), true);
      const stored = read(scope, at, epoch);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70);
      return stored;
    };
    eq(gate.remainingMs(), 0);
    eq(q.contracts.report(options.contract)?.expired, true);
    eq(gate.available(), false);
  } finally {
    q.close();
  }
});
Deno.test("独立した契約照会が準備中に枯渇を検出したら保存・停止し、復活後も次の監視まで起動しない", async () => {
  const { q, host, supervisor, options, stop, opened } = setup();
  let n = 0;
  const start = Date.now() - 100;
  options.contract = contractProvider({
    ...options.contract,
    origin: "https://quota.example.invalid",
    timeoutMs: 400,
    request: (req) => {
      n++;
      return Promise.resolve(
        Response.json({
          ...entitlement(req.headers.get("X-Steward-Nonce")!, 5000),
          asOf: start + n,
          remaining: n === 2 ? 0 : 1,
        }),
      );
    },
  });
  let lifetime: AbortSignal | undefined;
  options.prepare = (_, signal) => {
    lifetime = signal;
    return new Promise(() => {});
  };
  options.observe = () =>
    Promise.resolve({
      quotaAvailable: true,
      ...n >= 2
        ? { restored: { issue: 1, attempt: 1, changeId: "window-2" } }
        : {},
    });
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    await monitorRoles(supervisor, options, () => {
      if (n === 1) eq(q.get(1)?.stage, "working");
      if (n === 2) {
        eq(q.get(1)?.hold, "quota");
        eq(q.get(1)?.checkpoint, "1/1");
        eq(lifetime?.aborted, true);
        eq(host.active, undefined);
      }
      if (n >= 3) stop.abort();
      return Promise.resolve();
    });
    eq(n, 3);
    eq(q.get(1)?.stage, "queued");
    eq(q.get(1)?.attempt, 1);
    eq(opened(), 0);
  } finally {
    clearTimeout(timer);
    q.close();
  }
});
for (const cause of ["local", "observed", "cpu", "network"]) {
  Deno.test(
    "契約元の照会が停止しても現在の作業の停止条件を先に反映する " + cause,
    async () => {
      const { q, host, options, supervisor, stop, opened } = setup();
      let reads = 0, ticks = 0, waits = 0, aborted = false, available = true;
      options.observationMs = 5000;
      options.preparationMs = 5000;
      options.contract.read = (n, signal) => {
        if (++reads === 1) return Promise.resolve(entitlement(n, 5000));
        signal.addEventListener("abort", () => aborted = true, { once: true });
        return new Promise(() => {});
      };
      options.quotaAvailable = () => available;
      options.observe = () =>
        Promise.resolve(
          ++ticks === 1 ? { quotaAvailable: true } : {
            quotaAvailable: cause !== "observed",
            sample: {
              generation: "1/1",
              usage: {
                cpu: cause === "cpu" ? 100 : 1,
                memoryMiB: 1,
                diskMiB: 1,
                seconds: 1,
              },
              network: cause === "network",
            },
          },
        );
      const timer = setTimeout(() => stop.abort(), 800);
      try {
        await monitorRoles(supervisor, options, () => {
          if (++waits === 1) available = cause !== "local";
          else stop.abort();
          return Promise.resolve();
        });
        eq(waits, 2);
        eq(aborted, true);
        eq(host.active, undefined);
        eq(opened(), 0);
        eq(q.get(1)?.checkpoint, "1/1");
        eq(
          q.get(1)?.reason,
          cause === "cpu"
            ? "resource limit exceeded"
            : cause === "network"
            ? "network not permitted"
            : "contract quota exhausted",
        );
      } finally {
        clearTimeout(timer);
        q.close();
      }
    },
  );
}
Deno.test("観測と契約元の両方が停止してもローカルの利用取消で保存して停止する", async () => {
  const { q, host, options, supervisor, stop } = setup();
  let reads = 0, observations = 0, allowed = true, retired = false;
  options.observationMs = 5000;
  options.preparationMs = 5000;
  options.contract.read = (n) =>
    ++reads === 1
      ? Promise.resolve(entitlement(n, 5000))
      : new Promise(() => {});
  options.observe = () =>
    ++observations === 1
      ? Promise.resolve({ quotaAvailable: true })
      : new Promise(() => {});
  options.quotaAvailable = () => allowed;
  options.prepare = (_, signal) =>
    new Promise(() =>
      signal.addEventListener("abort", () => {
        retired = !stop.signal.aborted;
        stop.abort();
      }, { once: true })
    );
  const timer = setTimeout(() => stop.abort(), 1300);
  try {
    await monitorRoles(supervisor, options, () => {
      allowed = false;
      return Promise.resolve();
    });
    eq(retired, true);
    eq(reads, 2);
    eq(observations, 2);
    eq(host.active, undefined);
    eq(q.get(1)?.checkpoint, "1/1");
    eq(q.get(1)?.hold, "quota");
  } finally {
    clearTimeout(timer);
    q.close();
  }
});
Deno.test("古い試行の上限超過では現担当を停止せず、照会待ち中の観測オブジェクトの変更を反映しない", async () => {
  const { q, host, options, supervisor, stop } = setup();
  let n = 0, waits = 0;
  const sample = {
    generation: "1/0",
    network: true,
    usage: { cpu: 100, memoryMiB: 1, diskMiB: 1, seconds: 1 },
  };
  options.observe = () => Promise.resolve({ quotaAvailable: true, sample });
  options.contract.read = async (nonce) => {
    if (++n === 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      sample.generation = "1/1";
    }
    return entitlement(nonce, 5000);
  };
  try {
    await monitorRoles(supervisor, options, () => {
      if (++waits === 2) {
        eq(q.get(1)?.stage, "working");
        eq(host.active?.id, "1/1");
        stop.abort();
      }
      return Promise.resolve();
    });
    eq(n, 2);
    eq(q.get(1)?.hold, "interrupted");
  } finally {
    stop.abort();
    q.close();
  }
});
Deno.test("担当の応答・終了通知と契約元が同時に停止しても、枠を維持して再起動後に同じ試行だけを片付ける", () =>
  stalledQuotaFlow(false));
Deno.test("担当が応答せず監視が次の周期を待つ間に別接続で契約照会が失敗したら、保存・停止して再起動後も枠を維持する", () =>
  stalledQuotaFlow(true));

async function stalledQuotaFlow(peerFailure: boolean) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, host, options, supervisor, driver, stop } = setup(path);
  const sent = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let opened = 0, stops = 0, reads = 0, observations = 0, waits = 0;
  options.observationMs = 5000;
  options.preparationMs = 5000;
  options.contract.read = (n) =>
    ++reads === 1
      ? Promise.resolve(entitlement(n, 5000))
      : new Promise(() => {});
  options.observe = () =>
    Promise.resolve({ quotaAvailable: ++observations === 1 });
  options.prepare = () =>
    Promise.resolve({
      ...driver,
      timeoutMs: 5000,
      open: () => {
        opened++;
        const transport = fake("synthetic-session", [], []);
        const writer = transport.input.getWriter();
        return {
          output: transport.output,
          input: new WritableStream<Uint8Array>({
            write(bytes) {
              const message = JSON.parse(new TextDecoder().decode(bytes));
              if (message.method === "session/prompt") {
                sent.resolve();
                return;
              }
              return writer.write(bytes);
            },
          }),
          async stop() {
            stops++;
            if (peerFailure) stop.abort();
            await finish.promise;
            writer.releaseLock();
            await transport.stop();
          },
        };
      },
    });
  const deadline = setTimeout(() => stop.abort(), 2000);
  try {
    try {
      await monitorRoles(supervisor, options, async () => {
        if (++waits === 1) {
          await sent.promise;
          host.confirm = false;
          if (peerFailure) {
            const other = new Queue(path);
            try {
              const gate = new ContractQuota({
                ...options.contract,
                read: () => Promise.resolve(null),
              }, other.contracts);
              eq(await gate.refresh(options.signal), false);
            } finally {
              other.close();
            }
            if (!options.signal.aborted) {
              await new Promise<void>((resolve) =>
                options.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                })
              );
            }
          }
        } else stop.abort();
      });
      eq(waits, peerFailure ? 1 : 2);
      eq(opened, 1);
      eq(stops, 1);
      eq(reads, peerFailure ? 1 : 2);
      eq(q.occupied(), true);
      eq(q.stopPlan(q.workingJob()!)?.ref, "1/1");
      eq(q.sessionPointer(1, "triage")?.session, "synthetic-session");
      eq(q.sessionPointer(1, "investigate"), undefined);
    } finally {
      clearTimeout(deadline);
      finish.resolve();
      q.close();
    }
    const restarted = new Queue(path);
    try {
      const next = new Supervisor(restarted, host);
      eq(next.recoverPending(), "stopping");
      eq(restarted.occupied(), true);
      host.confirm = true;
      eq(next.recoverPending(), "stopped");
      eq(restarted.get(1)?.hold, "quota");
      eq(restarted.get(1)?.attempt, 1);
      eq(restarted.get(1)?.checkpoint, "1/1");
      eq(restarted.occupied(), false);
      eq(opened, 1);
    } finally {
      restarted.close();
    }
  } finally {
    Deno.removeSync(path);
  }
}

for (const fault of ["abort", "emergency", "revoked", "foreign"]) {
  Deno.test(
    "取得済みの作業枠からホスト作成までの取消と別キューの許可を拒否 " + fault,
    async () => {
      const { q, host, supervisor, stop, options } = setup();
      const peer = new Queue();
      const gate = supervisor.contractQuota(options.contract);
      const other = new ContractQuota(options.contract, peer.contracts);
      const signal = stop.signal;
      try {
        eq(await gate.refresh(signal), true);
        eq(await other.refresh(signal), true);
        const claim = q.claim.bind(q);
        let claimed = false, called = false;
        q.claim = (...args) => {
          const job = claim(...args);
          if (job) {
            claimed = true;
            if (fault === "abort") stop.abort();
            else if (fault === "emergency") q.requestMode("emergency");
            else if (fault === "revoked") {
              gate.validFor = () => false;
            }
          }
          return job;
        };
        const result = await supervisor.tickVerified({ quotaAvailable: true }, {
          ...options,
          contractGate: fault === "foreign" ? other : gate,
          onStarted: () => {
            called = true;
          },
        });
        eq(host.active, undefined);
        eq(called, false);
        if (fault === "foreign") {
          eq(claimed, false);
          eq(result, "quota");
          eq(q.get(1)?.attempt, 0);
        } else {
          eq(claimed, true);
          eq(result, "stopping");
          eq(q.occupied(), true);
          host.confirmNeverStarted("1/1");
          eq(supervisor.recoverPending(), "stopped");
          if (fault === "revoked") eq(q.get(1)?.hold, "quota");
        }
      } finally {
        peer.close();
        q.close();
      }
    },
  );
}

Deno.test("担当準備失敗の保留書込が一度失敗しても監視が同じ世代の終了を引き継ぐ", async () => {
  const { q, supervisor, stop, options, opened, host } = setup();
  const prepare = q.prepareStop.bind(q);
  let writes = 0;
  q.prepareStop = (...args) => {
    if (++writes === 1) throw Error("private storage");
    return prepare(...args);
  };
  options.prepare = () => Promise.reject(Error("private role"));
  try {
    await monitorRoles(supervisor, options, async () => {
      await new Promise((r) => setTimeout(r, 10));
      stop.abort();
    });
    eq(opened(), 0);
    eq(writes, 2);
    eq(q.get(1)?.reason, "role preparation unconfirmed");
    eq(q.occupied(), false);
    eq(host.active, undefined);
    eq(JSON.stringify(q.history()).includes("private"), false);
  } finally {
    q.close();
  }
});

for (
  const fault of [
    "foreign",
    "revoked",
    "denied",
    "unavailable",
    "emergency",
    "replacement",
    "healthy",
  ]
) {
  Deno.test(
    "稼働中の環境照合を終えた時点の契約と許可を同一世代に適用 " + fault,
    async () => {
      const { q, host, supervisor, options } = setup(), peer = new Queue();
      const gate = supervisor.contractQuota(options.contract);
      const other = new ContractQuota(options.contract, peer.contracts);
      try {
        eq(await gate.refresh(options.signal), true);
        eq(await other.refresh(options.signal), true);
        eq(supervisor.tick({ quotaAvailable: true }), "started");
        const inventory = host.inventory.bind(host);
        let sampled = false;
        host.inventory = () => {
          const result = inventory();
          sampled = true;
          if (fault === "revoked") gate.validFor = () => false;
          return result;
        };
        const outcome = await supervisor.tickVerified(
          { quotaAvailable: true },
          {
            ...options,
            contractGate: fault === "foreign" ? other : gate,
            quotaAvailable: () => {
              if (!sampled) return true;
              if (fault === "unavailable") throw Error("private");
              if (fault === "emergency") q.requestMode("emergency");
              if (fault === "replacement") {
                supervisor.worker.stop(q.get(1)!, "saved", {
                  stage: "blocked",
                  reason: "previous",
                });
                return false;
              }
              return fault !== "denied";
            },
          },
        );
        if (fault === "healthy") {
          eq(outcome, "working");
          eq(q.occupied(), true);
          return;
        }
        eq(outcome, fault === "replacement" ? "unconfirmed" : "stopped");
        eq(host.active, undefined);
        eq(q.occupied(), false);
        if (fault === "replacement") eq(q.get(1)?.reason, "previous");
        else if (fault === "emergency") eq(q.get(1)?.reason, "emergency");
        else eq(q.get(1)?.hold, "quota");
      } finally {
        q.close();
        peer.close();
      }
    },
  );
}

Deno.test("別接続の契約照会障害を準備中に確認し、枠を保存して次の担当を起動しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const { q, supervisor, options, stop, host, opened } = setup(path);
  const peer = new Queue(path);
  const failure = new ContractQuota({
    ...options.contract,
    read: () => Promise.reject(Error("synthetic outage")),
  }, peer.contracts);
  options.intervalMs = 10000;
  options.preparationMs = 6000;
  options.prepare = (_, signal) =>
    new Promise(() => {
      signal.addEventListener("abort", () => stop.abort(), { once: true });
      void failure.refresh(new AbortController().signal);
    });
  const timer = setTimeout(() => stop.abort(), 2000);
  try {
    await monitorRoles(supervisor, options);
    eq(q.get(1)?.hold, "quota");
    eq(host.active, undefined);
    eq(opened(), 0);
    eq(peer.contracts.readStatus(options.contract)?.state, "failed");
  } finally {
    clearTimeout(timer);
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("契約照会の取消や古い失敗は別担当の許可を奪わず、最新の障害を挟んだ着手は試行数を消費しない", async () => {
  const { q, supervisor, options } = setup();
  const signal = options.signal;
  const time = Date.now() - 100;
  const make = () =>
    supervisor.contractQuota({
      ...options.contract,
      read: (n) => Promise.resolve({ ...entitlement(n, 10000), asOf: time }),
    });
  const gate = make();
  try {
    const slow = Promise.withResolvers<null>();
    const late = supervisor.contractQuota({
      ...options.contract,
      read: () => slow.promise,
    });
    const older = late.refresh(signal);
    eq(await gate.refresh(signal), true);
    slow.resolve(null);
    eq(await older, false);
    eq(gate.available(), true);
    const stop = new AbortController();
    const local = supervisor.contractQuota({
      ...options.contract,
      read: () => new Promise(() => {}),
    });
    const cancelled = local.refresh(stop.signal);
    stop.abort();
    eq(await cancelled, false);
    eq(gate.available(), true);
    const candidate = q.claimCandidate()!;
    const fail = supervisor.contractQuota({
      ...options.contract,
      read: () => Promise.resolve(null),
    });
    eq(await fail.refresh(signal), false);
    const current = make();
    eq(await current.refresh(signal), true);
    eq(q.claim(candidate, undefined, { signal, contractGate: gate }), null);
    eq(q.get(1)?.attempt, 0);
    eq(
      q.claim(candidate, undefined, { signal, contractGate: current })?.attempt,
      1,
    );
  } finally {
    q.close();
  }
});
