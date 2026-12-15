import { control } from "./controls.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import { defaults, MockGVisor } from "./worker.ts";

const ready = { quotaAvailable: true };
const unavailable = { quotaAvailable: false };
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("契約枠なし・一時停止中は未着手。稼働中の世代が不明なら枠を維持", () => {
  const q = new Queue(), host = new MockGVisor();
  const s = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    eq(s.tick(unavailable), "quota");
    q.setMode("paused");
    eq(s.tick(ready), "paused");
    eq(q.get(1)?.attempt, 0);
    eq(host.active, undefined);
    q.setMode("running");
    eq(s.tick(ready), "started");
    eq(s.tick(ready), "working");
    eq(new Supervisor(q, new MockGVisor()).tick(ready), "unconfirmed");
    eq(q.get(1)?.stage, "working");
    eq(q.get(2)?.attempt, 0);
    eq(host.active?.id, "1/1");
  } finally {
    q.close();
  }
});

for (const emergency of [false, true]) {
  Deno.test(
    "再起動時の終了確認を新規着手より優先 emergency=" + emergency,
    () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      const host = new MockGVisor();
      try {
        q.receive(opened(1));
        q.receive(opened(2));
        const job = new Supervisor(q, host).worker.start()!;
        if (emergency) {
          q.setMode("emergency");
        } else {
          q.prepareStop(job, "saved", { stage: "reporter", reason: "version" });
        }
        q.close();
        q = new Queue(path);
        const s = new Supervisor(q, host);
        host.confirm = false;
        eq(s.tick(unavailable), "stopping");
        eq(q.get(1)?.stage, "working");
        eq(host.active?.id, "1/1");
        host.confirm = true;
        eq(s.tick(ready), "stopped");
        eq(host.active, undefined);
        eq(q.get(2)?.attempt, 0);
        eq(q.get(1)?.stage, emergency ? "blocked" : "reporter");
        eq(q.get(1)?.hold, emergency ? "interrupted" : null);
        eq(s.tick(ready), emergency ? "emergency" : "started");
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("模擬資源超過で保留。終了待ちと再開後の古い計測で別世代を止めない", () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    eq(s.tick(ready), "started");
    const sample = { generation: "1/1", usage: defaults };
    eq(s.tick({ ...ready, sample }), "working");
    const over = {
      ...sample,
      usage: { ...defaults, seconds: defaults.seconds + 1 },
    };
    host.confirm = false;
    eq(s.tick({ ...ready, sample: over }), "stopping");
    eq(q.get(1)?.stage, "working");
    host.confirm = true;
    eq(s.tick(ready), "stopped");
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.reason, "resource limit exceeded");
    eq(q.resume(1, "changed", "reduced workload"), true);
    eq(s.tick(ready), "started");
    eq(s.tick({ ...ready, sample: over }), "working");
    eq(host.active?.id, "1/2");
    eq(
      s.tick({
        ...ready,
        sample: { ...sample, generation: "1/2", network: true },
      }),
      "stopped",
    );
    eq(host.active, undefined);
    eq(q.get(1)?.reason, "network not permitted");
  } finally {
    q.close();
  }
});

Deno.test("契約枠復活を試行と変更 ID に結び、再起動後の再送も無視", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const host = new MockGVisor();
  let s = new Supervisor(q, host);
  const exhaust = () =>
    s.worker.runSession(
      q.get(1)!,
      "triage",
      {
        resume: () => false,
        create: () => {
          throw Error("unexpected session");
        },
      },
      { report: "", criteria: "", diff: "", evidence: "" },
      false,
    );
  const restored = { issue: 1, attempt: 1, changeId: "window-1" };
  try {
    q.receive(opened(1));
    eq(s.tick(ready), "started");
    eq(exhaust(), null);
    const revision = q.revision(1);
    for (const expected of [undefined, q.get(1)]) {
      eq(
        control(
          q,
          s.worker,
          { id: "operator", grants: ["decision", "view"] },
          {
            action: "decision",
            issue: 1,
            changeId: restored.changeId,
            reason: "quota ok",
            expected,
          },
          undefined,
          revision,
        ),
        false,
      );
      eq(q.get(1)?.hold, "quota");
      eq(q.revision(1), revision);
    }
    eq(s.tick({ ...unavailable, restored }), "quota");
    eq(
      s.tick({ ...ready, restored: { ...restored, changeId: " " } }),
      "ignored",
    );
    eq(s.tick({ ...ready, restored }), "resumed");
    eq(q.get(1)?.stage, "queued");
    eq(s.tick({ ...ready, restored }), "ignored");
    eq(s.tick(ready), "started");
    eq(exhaust(), null);
    q.close();
    q = new Queue(path);
    s = new Supervisor(q, host);
    eq(
      s.tick({ ...ready, restored: { ...restored, changeId: "window-2" } }),
      "ignored",
    );
    eq(s.tick({ ...ready, restored: { ...restored, attempt: 2 } }), "ignored");
    eq(q.get(1)?.hold, "quota");
    eq(
      s.tick({
        ...ready,
        restored: { issue: 1, attempt: 2, changeId: "window-2" },
      }),
      "resumed",
    );
    eq(q.history().filter((h) => h.event === "resumed").length, 2);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("契約枠復活で失敗・仕様・手動・担当済み・機密・中断を解除しない", () => {
  const q = new Queue(":memory:", 1), s = new Supervisor(q, new MockGVisor());
  try {
    for (
      const next of [
        { stage: "failed", reason: "timeout" },
        { stage: "blocked", hold: "spec", reason: "spec" },
        { stage: "blocked", reason: "manual" },
        { stage: "blocked", hold: "interrupted", reason: "emergency" },
      ] as const
    ) {
      q.receive(opened(q.list().length + 1));
      eq(s.worker.stop(s.worker.start()!, "saved", next), true);
    }
    q.receive(opened(5), false, undefined, "assigned");
    q.receive(opened(6), false, undefined, "security");
    const before = q.list();
    for (const { issue, attempt } of before) {
      const restored = { issue, attempt, changeId: "window" };
      eq(s.tick({ ...ready, restored }), "ignored");
    }
    eq(JSON.stringify(q.list()), JSON.stringify(before));
    eq(s.tick(ready), "idle");
  } finally {
    q.close();
  }
});

Deno.test("別案件の稼働中に契約枠が復活しても二重着手せず手動順位を守る", () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  try {
    for (const issue of [1, 2, 3]) q.receive(opened(issue));
    s.worker.stop(s.worker.start()!, "saved", {
      stage: "blocked",
      hold: "quota",
      reason: "contract quota exhausted",
    });
    const other = s.worker.start()!;
    const restored = { issue: 1, attempt: 1, changeId: "window" };
    eq(s.tick({ ...ready, restored }), "resumed");
    eq(q.get(1)?.stage, "queued");
    eq(host.active?.id, "2/1");
    eq(q.rank(3, 0, "urgent", "human"), true);
    s.worker.stop(other, "saved", { stage: "reporter", reason: "version" });
    eq(s.tick(ready), "started");
    eq(host.active?.id, "3/1");
    eq(q.get(1)?.attempt, 1);
  } finally {
    q.close();
  }
});

Deno.test("作業中の枠消失は終了確認まで占有し、復活後は再キューを経て次の試行に進む", () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  const restored = { issue: 1, attempt: 1, changeId: "restored-1" };
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    eq(s.tick(ready), "started");
    eq(new Supervisor(q, new MockGVisor()).tick(unavailable), "unconfirmed");
    eq(q.stopPlan(q.get(1)!), null);
    host.confirm = false;
    eq(s.tick(unavailable), "stopping");
    eq(q.get(1)?.stage, "working");
    eq(host.active?.id, "1/1");
    eq(s.tick({ ...ready, restored }), "stopping");
    eq(q.get(2)?.attempt, 0);
    host.confirm = true;
    eq(s.tick({ ...ready, restored }), "stopped");
    eq(host.active, undefined);
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.hold, "quota");
    eq(q.get(1)?.checkpoint, "1/1");
    eq(q.get(1)?.failures, 0);
    eq(s.tick({ ...unavailable, restored }), "quota");
    eq(s.tick({ ...ready, restored }), "resumed");
    eq(s.tick({ ...ready, restored }), "ignored");
    eq(q.get(1)?.stage, "queued");
    eq(s.tick(ready), "started");
    eq(host.active?.id, "1/2");
    eq(s.tick(unavailable), "stopped");
    eq(q.get(1)?.checkpoint, "1/1");
    eq(q.get(1)?.hold, "quota");
    eq(q.get(2)?.attempt, 0);
  } finally {
    q.close();
  }
});

Deno.test("契約枠消失と同時の資源超過、終了待ち中の緊急停止を優先する", () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    eq(s.tick(ready), "started");
    const sample = {
      generation: "1/1",
      usage: { ...defaults, cpu: defaults.cpu + 1 },
    };
    eq(s.tick({ ...unavailable, sample }), "stopped");
    eq(q.get(1)?.reason, "resource limit exceeded");
    eq(q.get(1)?.hold, null);
    eq(s.tick(ready), "started");
    host.confirm = false;
    eq(s.tick({ ...unavailable, sample }), "stopping");
    q.setMode("emergency");
    host.confirm = true;
    eq(s.tick(unavailable), "stopped");
    eq(q.get(2)?.hold, "interrupted");
    eq(q.get(2)?.reason, "emergency");
    eq(s.tick(ready), "emergency");
  } finally {
    q.close();
  }
});
Deno.test("作業環境の確認中に利用枠が撤回されたら復活通知を消費せず保留を維持", async () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    eq(s.tick(ready), "started");
    eq(s.tick(unavailable), "stopped");
    let permitted = true;
    const inventory = host.inventory.bind(host);
    host.inventory = () => {
      permitted = false;
      return inventory();
    };
    const restored = { issue: 1, attempt: 1, changeId: "restored" };
    const verify = () =>
      s.tickVerified({ ...ready, restored }, {
        context: s.observationContext(),
        signal: new AbortController().signal,
        request: () => {
          throw Error("unexpected read");
        },
        quotaAvailable: () => permitted,
      });
    eq(await verify(), "quota");
    eq(q.get(1)?.hold, "quota");
    host.inventory = inventory;
    permitted = true;
    eq(await verify(), "resumed");
  } finally {
    q.close();
  }
});
Deno.test("別接続で復活直前に枠切れを記録しても通常保留・緊急中断の復活確認を消費しない", async () => {
  for (const interrupted of [false, true]) {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const q = new Queue(path),
      peer = new Queue(path),
      host = new MockGVisor(),
      s = new Supervisor(q, host);
    try {
      q.receive(opened(1));
      eq(s.tick(ready), "started");
      host.confirm = !interrupted;
      eq(s.tick(unavailable), interrupted ? "stopping" : "stopped");
      if (interrupted) {
        eq(q.requestMode("emergency"), true);
        host.confirm = true;
        eq(s.recoverPending(), "stopped");
        eq(q.requestMode("running"), true);
      }
      const signal = new AbortController().signal;
      let at = Date.now() - 500;
      const policy = (remaining: number) => ({
        contract: "fixture",
        unit: "credits",
        maxAgeMs: 60000,
        read: (nonce: string) =>
          Promise.resolve({
            contract: "fixture",
            unit: "credits",
            nonce,
            asOf: at,
            expires: at + 60000,
            active: true,
            paidFallback: false,
            remaining,
          }),
      });
      const contractGate = s.contractQuota(policy(1));
      eq(await contractGate.refresh(signal), true);
      const other = new Supervisor(peer, new MockGVisor()).contractQuota(
        policy(0),
      );
      const before = q.revision(1);
      const restore = () =>
        s.tickVerified({
          quotaAvailable: true,
          restored: { issue: 1, attempt: 1, changeId: "window-2" },
        }, {
          signal,
          request: () => {
            throw Error("Unexpected read");
          },
          quotaAvailable: () => true,
          contractGate,
        });
      at++;
      eq(await other.refresh(signal), false);
      eq(await restore(), "ignored");
      eq(q.revision(1), before);
      eq(q.get(1)?.hold, interrupted ? "interrupted" : "quota");
      at++;
      eq(await contractGate.refresh(signal), true);
      eq(await restore(), interrupted ? "quota-confirmed" : "resumed");
      eq(q.get(1)?.stage, interrupted ? "blocked" : "queued");
    } finally {
      peer.close();
      q.close();
      Deno.removeSync(path);
    }
  }
});

for (const fault of ["quota", "resource", "peer", "emergency"]) {
  Deno.test(
    "停止記録を書けなくても担当を直ちに取り消し、次の正常観測より先に停止する " +
      fault,
    () => {
      const q = new Queue(),
        host = new MockGVisor(),
        s = new Supervisor(q, host);
      try {
        q.receive(opened(1));
        q.receive(opened(2));
        eq(s.tick(ready), "started");
        const job = q.get(1)!;
        const prepare = q.prepareStop.bind(q);
        let writes = 0;
        q.prepareStop = (...args) => {
          if (++writes <= 2) throw Error("fixture");
          return prepare(...args);
        };
        for (let i = 0; i < 2; i++) {
          let failed = false;
          try {
            s.tick(
              i ? ready : fault === "resource"
                ? {
                  ...ready,
                  sample: {
                    generation: "1/1",
                    usage: { ...defaults, cpu: defaults.cpu + 1 },
                  },
                }
                : unavailable,
            );
          } catch {
            failed = true;
          }
          eq(failed, true);
          eq(s.worker.lifetime("1/1").aborted, true);
          eq(q.occupied(), true);
          eq(q.stopPlan(job), null);
        }
        if (fault === "peer") {
          prepare(job, "prior", {
            stage: "blocked",
            reason: "prior",
            hold: "spec",
          });
        }
        if (fault === "emergency") q.requestMode("emergency");
        host.confirm = false;
        eq(s.tick(ready), "stopping");
        eq(q.get(2)?.attempt, 0);
        host.confirm = true;
        eq(new Supervisor(q, host).recoverPending(), "stopped");
        eq(
          q.get(1)?.reason,
          fault === "resource"
            ? "resource limit exceeded"
            : fault === "peer"
            ? "prior"
            : fault === "emergency"
            ? "emergency"
            : "contract quota exhausted",
        );
        eq(
          q.dashboardJobs().find((j) => j.issue === 1)?.quotaPending,
          fault === "emergency" ? true : undefined,
        );
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("保存できなかった中断を再試行する直前に別の監視が確定した保留を優先する", () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  try {
    q.receive(opened(1));
    const job = s.worker.start()!;
    const prepare = q.prepareStop.bind(q);
    let writes = 0;
    q.prepareStop = (...args) => {
      if (++writes === 1) throw Error("fixture");
      if (writes === 2) {
        prepare(job, "peer", {
          stage: "blocked",
          reason: "contract quota exhausted",
          hold: "quota",
        });
      }
      return prepare(...args);
    };
    try {
      s.worker.stop(job, "local", {
        stage: "blocked",
        reason: "role flow cancelled",
        hold: "interrupted",
      });
    } catch {
      eq(writes, 1);
    }
    eq(s.recoverPending(), "stopped");
    eq(q.get(1)?.hold, "quota");
    eq(q.get(1)?.checkpoint, "peer");
  } finally {
    q.close();
  }
});
