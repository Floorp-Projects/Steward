import { opened } from "./demo.ts";
import { monitor, monitorVerified } from "./loop.ts";
import { Queue } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import { defaults, MockGVisor } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("観測と間隔待ちを直列化し、停止後は次の観測をしない", async () => {
  const q = new Queue(), stop = new AbortController();
  const s = new Supervisor(q, new MockGVisor());
  const order: string[] = [];
  try {
    q.receive(opened(1));
    await monitor(
      s,
      73,
      async (signal) => {
        eq(signal, stop.signal);
        order.push("observe");
        await Promise.resolve();
        return { quotaAvailable: order.length > 1 };
      },
      stop.signal,
      async (ms) => {
        order.push(ms + "/" + q.get(1)?.stage);
        await Promise.resolve();
        if (order.length >= 4) stop.abort();
      },
    );
    eq(order.join(), "observe,73/queued,observe,73/working");
    eq(q.get(1)?.attempt, 1);
  } finally {
    q.close();
  }
});

Deno.test("停止済み・観測中の停止・遅れて届く観測で着手しない", async () => {
  const q = new Queue(), stop = new AbortController();
  const s = new Supervisor(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const pending = Promise.withResolvers<{ quotaAvailable: boolean }>();
    const loop = monitor(s, 31, () => pending.promise, stop.signal);
    stop.abort();
    await loop;
    pending.resolve({ quotaAvailable: true });
    await monitor(s, 31, () => {
      throw Error("unexpected observation");
    }, stop.signal);
    eq(q.get(1)?.attempt, 0);
    eq(q.get(1)?.stage, "queued");
  } finally {
    q.close();
  }
});

Deno.test("不正な間隔で観測を開始しない", async () => {
  const q = new Queue();
  const s = new Supervisor(q, new MockGVisor());
  try {
    for (const ms of [0, -1, NaN, Infinity, 2 ** 31]) {
      try {
        await monitor(s, ms, () => {
          throw Error("observed");
        }, new AbortController().signal);
        throw Error("accepted invalid interval");
      } catch (error) {
        eq(error instanceof RangeError, true);
      }
    }
  } finally {
    q.close();
  }
});

for (const mode of ["throw", "reject", "pending"]) {
  Deno.test(
    "観測と記録の両方を失っても作業を終了し、監視を継続 " + mode,
    async () => {
      const q = new Queue(),
        host = new MockGVisor(),
        s = new Supervisor(q, host);
      const stop = new AbortController();
      try {
        q.receive(opened(1));
        s.worker.start();
        let waits = 0, observations = 0;
        const reports: string[] = [];
        await monitorVerified(s, {
          intervalMs: 20,
          observationMs: 50,
          signal: stop.signal,
          observe: () => {
            observations++;
            return Promise.reject(Error("unavailable"));
          },
          request: () => {
            throw Error("unexpected request");
          },
          quotaAvailable: () => false,
          record: (state) => {
            reports.push(state + "/" + q.get(1)?.stage);
            if (mode === "throw") throw Error("log unavailable");
            if (mode === "reject") {
              return Promise.reject(Error("log unavailable"));
            }
            return new Promise<void>(() => {});
          },
        }, async () => {
          if (++waits === 2) stop.abort();
          await Promise.resolve();
        });
        eq(observations, 2);
        eq(host.active, undefined);
        eq(q.get(1)?.hold, "quota");
        eq(
          reports.join(),
          "observation-unavailable/blocked,stopped/blocked,observation-unavailable/blocked,quota/blocked",
        );
      } finally {
        q.close();
      }
    },
  );
}

for (const change of ["replaced", "resumed", "emergency"]) {
  Deno.test(
    "観測中の世代交代と運転変更。旧利用枠で別の作業を止めず、停止処理は優先 " +
      change,
    async () => {
      const q = new Queue(),
        host = new MockGVisor(),
        s = new Supervisor(q, host);
      const stop = new AbortController(), reports: string[] = [];
      try {
        q.receive(opened(1));
        q.receive(opened(2));
        const first = s.worker.start()!;
        if (change === "resumed") s.tick({ quotaAvailable: false });
        await monitorVerified(s, {
          intervalMs: 1,
          observationMs: 500,
          signal: stop.signal,
          observe: () => {
            if (change === "replaced") {
              eq(
                s.worker.stop(first, "retired", {
                  stage: "reporter",
                  reason: "version",
                }),
                true,
              );
              eq(s.worker.start()?.issue, 2);
              return Promise.resolve({ quotaAvailable: false });
            }
            if (change === "emergency") q.requestMode("emergency");
            else {
              q.requestMode("paused");
              q.requestMode("running");
            }
            return Promise.resolve({
              quotaAvailable: true,
              restored: {
                issue: 1,
                attempt: first.attempt,
                changeId: "obsolete",
              },
            });
          },
          request: () => Promise.reject(Error("unexpected")),
          quotaAvailable: () => true,
          record: (state) => reports.push(state),
        }, () => {
          stop.abort();
          return Promise.resolve();
        });
        if (change === "replaced") {
          eq(q.get(2)?.stage, "working");
          eq(host.active?.id, "2/1");
        }
        if (change === "resumed") eq(q.get(1)?.hold, "quota");
        if (change === "emergency") eq(host.active, undefined);
        eq(reports.join(), change === "emergency" ? "stopped" : "stale");
      } finally {
        q.close();
      }
    },
  );
}
for (const phase of ["observe", "wait", "preflight", "cleanup"]) {
  Deno.test(
    "別接続の停止を通常監視の応答・待機期限と独立に処理する " + phase,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const file = Deno.makeTempFileSync({ dir: ".test" });
      const q = new Queue(file),
        peer = new Queue(file),
        host = new MockGVisor(),
        s = new Supervisor(q, host);
      const stop = new AbortController();
      const reports: string[] = [];
      let expired = false, readCancelled = false, requested = false;
      const timer = setTimeout(() => {
        expired = true;
        stop.abort();
      }, 1200);
      try {
        q.receive(opened(1));
        q.receive(opened(2));
        const job = phase === "preflight" ? null : s.worker.start()!;
        const requestStop = () => {
          if (requested) return;
          requested = true;
          if (phase === "cleanup") {
            host.confirm = false;
            peer.prepareStop(job!, "pinned", {
              stage: "blocked",
              hold: "spec",
              reason: "choice",
            });
          } else eq(peer.requestMode("emergency"), true);
        };
        const watch = (signal: AbortSignal) => {
          signal.addEventListener("abort", () => readCancelled = true, {
            once: true,
          });
          requestStop();
        };
        const observe = phase === "wait"
          ? () => Promise.resolve({ quotaAvailable: true })
          : (signal: AbortSignal) =>
            phase === "preflight"
              ? Promise.resolve({ quotaAvailable: true })
              : new Promise<never>(() => watch(signal));
        await monitorVerified(s, {
          signal: stop.signal,
          intervalMs: 8000,
          observationMs: 8000,
          quotaAvailable: () => true,
          observe,
          request: (_url, init) =>
            new Promise<Response>(() => watch(init!.signal!)),
          record(state) {
            reports.push(state);
            if (phase === "wait" && state === "working") requestStop();
            if (state === "stopping") {
              if (!q.occupied()) return;
              host.confirm = true;
            }
            if (state === "stopped" || state === "emergency") stop.abort();
          },
        });
        eq(expired, false);
        eq(requested, true);
        if (phase !== "wait") eq(readCancelled, true);
        eq(host.active, undefined);
        eq(q.occupied(), false);
        eq(q.get(2)?.attempt, 0);
        eq(
          q.get(1)?.hold,
          phase === "preflight"
            ? null
            : phase === "cleanup"
            ? "spec"
            : "interrupted",
        );
        if (phase === "cleanup") {
          eq(reports.includes("stopping"), true);
          eq(q.get(1)?.checkpoint, "pinned");
        }
      } finally {
        clearTimeout(timer);
        stop.abort();
        peer.close();
        q.close();
        Deno.removeSync(file);
      }
    },
  );
}

Deno.test("監視元が無応答でも所有者の実時間上限で停止し、削除の受領まで次の案件に進まない", async () => {
  const q = new Queue(),
    host = Object.assign(new MockGVisor(), {
      limits: { ...defaults, seconds: 0.15 },
    }),
    s = new Supervisor(q, host),
    peer = new Supervisor(q, host);
  const stop = new AbortController(), states: string[] = [];
  const timer = setTimeout(() => stop.abort(), 1800);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    eq(s.worker.start()?.issue, 1);
    const lifetime = s.worker.lifetime("1/1");
    host.confirm = false;
    let cancelled = false;
    eq(peer.recoverPending(), undefined);
    await monitorVerified(s, {
      signal: stop.signal,
      intervalMs: 8000,
      observationMs: 8000,
      quotaAvailable: () => true,
      observe: (signal) =>
        new Promise<never>(() =>
          signal.addEventListener("abort", () => cancelled = true, {
            once: true,
          })
        ),
      request: () => Promise.reject(Error("unexpected")),
      record(state) {
        states.push(state);
        if (state === "stopping" && q.occupied() && lifetime.aborted) {
          host.confirm = true;
        }
        if (state === "stopped") stop.abort();
      },
    });
    eq(states.join(), "stopping,stopped");
    eq(cancelled, true);
    eq(q.occupied(), false);
    eq(q.get(1)?.reason, "workspace deadline exceeded");
    eq(q.get(2)?.attempt, 0);
  } finally {
    clearTimeout(timer);
    stop.abort();
    q.close();
  }
});

Deno.test("監視の次周期より前でも期限後の担当権限を認めず、他の監視者は停止を代行しない", async () => {
  const q = new Queue(),
    host = Object.assign(new MockGVisor(), {
      limits: { ...defaults, seconds: 0.1 },
    });
  const s = new Supervisor(q, host), peer = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    eq(s.worker.start()?.issue, 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    eq(s.worker.owns("1/1"), false);
    eq(peer.recoverPending(), undefined);
    eq(q.occupied(), true);
    eq(s.recoverPending(), "stopped");
    eq(q.get(1)?.reason, "workspace deadline exceeded");
  } finally {
    q.close();
  }
});
for (const phase of ["queued", "working", "restore"]) {
  Deno.test(
    "同期の監視元が期限後に返した利用許可で着手・継続・保留解除しない " + phase,
    async () => {
      const q = new Queue(),
        host = new MockGVisor(),
        s = new Supervisor(q, host);
      const stop = new AbortController(), reports: string[] = [];
      try {
        q.receive(opened(1));
        if (phase !== "queued") eq(s.worker.start()?.issue, 1);
        if (phase === "restore") {
          eq(s.tick({ quotaAvailable: false }), "stopped");
        }
        let reads = 0;
        await monitorVerified(s, {
          signal: stop.signal,
          intervalMs: 5,
          observationMs: 30,
          quotaAvailable: () => true,
          observe: () => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
            return Promise.resolve({
              quotaAvailable: true,
              restored: phase === "restore"
                ? { issue: 1, attempt: 1, changeId: "stale-quota" }
                : undefined,
            });
          },
          request: () => {
            reads++;
            return Promise.reject(Error("unexpected"));
          },
          record: (state) => {
            reports.push(state);
          },
        }, async () => {
          stop.abort();
          await Promise.resolve();
        });
        eq(reads, 0);
        const monitor = q.observations.report()?.find((row) =>
          row.key === "worker"
        );
        if (!monitor || !("result" in monitor)) {
          throw Error("Missing worker observation");
        }
        eq(monitor.phase, "stopped");
        eq(monitor.result, "unavailable");
        eq(q.get(1)?.stage, phase === "queued" ? "queued" : "blocked");
        if (phase !== "queued") eq(q.get(1)?.hold, "quota");
        eq(host.active, undefined);
        eq(
          reports.join(),
          "observation-unavailable," +
            (phase === "working" ? "stopped" : "quota"),
        );
      } finally {
        q.close();
      }
    },
  );
}
