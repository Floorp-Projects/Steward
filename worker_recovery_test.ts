import { DatabaseSync } from "node:sqlite";
import { control } from "./controls.ts";
import { opened } from "./demo.ts";
import { decideConflict, holdForConflict, knowledgeFor } from "./knowledge.ts";
import { Queue } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import {
  defaults,
  key,
  MockGVisor,
  type Retirement,
  Worker,
} from "./worker.ts";

const ready = { quotaAvailable: true };
function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
function rejects(action: () => unknown, reason: string) {
  try {
    action();
  } catch (e) {
    if (e instanceof Error && e.message === reason) return;
    throw e;
  }
  throw Error("Expected rejection");
}
function disk(
  name: string,
  run: (q: Queue, restart: () => Queue, path: string) => void,
) {
  Deno.test(name, () => {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      q.receive(opened(1));
      q.receive(opened(2));
      run(q, () => {
        q.close();
        return q = new Queue(path);
      }, path);
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  });
}

disk(
  "停止予定なしの再起動は所有者の失効と同じ世代の削除を照合し保留",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host);
    w.stop(w.start()!, "saved", { stage: "blocked", reason: "manual" });
    eq(q.resume(1, "change", "verified"), true);
    const job = w.start()!;
    eq(key(job), "1/2");
    q = restart();
    const s = new Supervisor(q, host);
    eq(s.tick(ready), "unconfirmed");
    eq(s.worker.reconcileOrphan("1/1"), false);
    eq(s.worker.reconcileOrphan("1/2"), false);
    rejects(
      () => s.worker.stop(job, "stale", { stage: "blocked", reason: "manual" }),
      "Unconfirmed workspace owner",
    );
    eq(q.stopPlan(job), null);
    rejects(() =>
      s.worker.runSession(
        job,
        "triage",
        {
          resume: () => false,
          create: () => "unexpected",
        },
        { report: "", criteria: "", diff: "", evidence: "" },
        true,
      ), "Unconfirmed workspace owner");
    eq(q.sessions().length, 0);
    const fence = host.fenceOrphan.bind(host);
    host.fenceOrphan = () => ({ state: "fenced", generation: "1/1" });
    eq(s.worker.reconcileOrphan("1/2"), false);
    eq(q.stopPlan(job), null);
    host.fenceOrphan = fence;
    host.loseOwner("1/2");
    host.confirm = false;
    eq(s.worker.reconcileOrphan("1/2"), false);
    eq(q.stopPlan(job)?.ref, "saved");
    eq(q.claim(), null);
    eq(host.active?.id, "1/2");
    q.setMode("paused");
    q = restart();
    const next = new Supervisor(q, host);
    eq(next.tick({ quotaAvailable: false }), "stopping");
    host.confirm = true;
    eq(next.tick({ quotaAvailable: false }), "stopped");
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.reason, "workspace owner lost");
    eq(q.get(1)?.checkpoint, "saved");
    eq(q.get(1)?.failures, 0);
    eq(q.get(2)?.attempt, 0);
    q.setMode("running");
    eq(
      next.tick({
        ...ready,
        restored: {
          issue: 1,
          attempt: 2,
          changeId: "window",
        },
      }),
      "ignored",
    );
    eq(next.tick(ready), "started");
    eq(next.worker.reconcileOrphan("1/2"), false);
    eq(host.active?.id, "2/1");
  },
);

disk(
  "確保直後の停止で空の一覧を未作成の証明に使わず、遅延起動も禁止",
  (q, restart) => {
    const job = q.claim()!;
    const host = new MockGVisor();
    q = restart();
    const w = new Worker(q, host);
    host.loseOwner(key(job));
    eq(w.reconcileOrphan(key(job)), false);
    eq(w.recover(), false);
    eq(q.claim(), null);
    eq(q.get(1)?.stage, "working");
    host.confirmNeverStarted(key(job));
    q = restart();
    eq(new Worker(q, host).recover(), true);
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.checkpoint, "1/1");
    eq(q.get(2)?.attempt, 0);
    rejects(() => host.start("1/1", defaults), "Workspace unavailable");
  },
);

for (const mode of ["before", "after", "mismatch", "unknown", "stale-list"]) {
  disk(
    "作成結果が不明なら新規着手とセッション開始を止めて再起動後も照合 " + mode,
    (q, restart) => {
      const host = new MockGVisor(), s = new Supervisor(q, host);
      const start = host.start.bind(host);
      const inventory = host.inventory.bind(host);
      host.start = (id, limits) => {
        if (mode !== "before") start(id, limits);
        if (mode === "mismatch") return { state: "started", generation: "1/9" };
        if (mode === "unknown") return { state: "unknown" };
        if (mode === "stale-list") {
          host.inventory = () => ({ state: "idle" });
          return { state: "started", generation: id };
        }
        throw Error("synthetic manager failure");
      };
      eq(s.tick(ready), "stopping");
      host.inventory = inventory;
      const job = q.get(1)!;
      eq(q.stopPlan(job)?.next.stage, "blocked");
      rejects(() =>
        s.worker.runSession(
          job,
          "triage",
          {
            resume: () => false,
            create: () => "unexpected",
          },
          { report: "", criteria: "", diff: "", evidence: "" },
          true,
        ), "Inactive claim");
      eq(q.sessions().length, 0);
      eq(q.claim(), null);
      q = restart();
      const next = new Supervisor(q, host);
      host.confirm = false;
      eq(next.tick(ready), "stopping");
      host.confirm = true;
      if (mode === "before") {
        eq(next.tick(ready), "stopping");
        // A delayed create may still arrive until the manager has fenced it.
        start(key(job), defaults);
      }
      eq(next.tick(ready), "stopped");
      eq(q.get(1)?.reason, "workspace start unconfirmed");
      eq(q.get(1)?.stage, "blocked");
      eq(q.get(2)?.attempt, 0);
      eq(host.active, undefined);
      rejects(() => start(key(job), defaults), "Workspace unavailable");
    },
  );
}

disk("資源判定の応答消失で監視を中断せず削除確認後に保留", (q) => {
  const host = new MockGVisor(), s = new Supervisor(q, host);
  eq(s.tick(ready), "started");
  host.permits = () => {
    throw Error("policy unavailable");
  };
  host.confirm = false;
  eq(
    s.tick({ ...ready, sample: { generation: "1/1", usage: defaults } }),
    "stopping",
  );
  eq(q.claim(), null);
  host.confirm = true;
  eq(s.tick(ready), "stopped");
  eq(q.get(1)?.reason, "resource policy unconfirmed");
  eq(q.get(2)?.attempt, 0);
});

disk("管理側の障害と別世代の稼働中は停止対象を変更しない", (q) => {
  const host = new MockGVisor(), s = new Supervisor(q, host);
  const inventory = host.inventory.bind(host);
  host.inventory = () => {
    throw Error("inventory offline");
  };
  eq(s.tick(ready), "unconfirmed");
  eq(s.worker.start(), null);
  eq(q.get(1)?.attempt, 0);
  host.inventory = inventory;
  const job = q.claim()!;
  host.start("2/3", defaults);
  let calls = 0;
  host.fenceOrphan = host.retire = () => {
    calls++;
    return { state: "unknown" };
  };
  eq(s.worker.reconcileOrphan(key(job)), false);
  eq(q.stopPlan(job), null);
  q.setMode("emergency");
  eq(s.tick(ready), "stopping");
  eq(calls, 0);
  eq(q.get(1)?.stage, "working");
  eq(host.active?.id, "2/3");
});

disk(
  "不完全な終了証明を拒否し、削除直後の応答喪失は同一世代で再照合",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host);
    const job = w.start()!;
    q.prepareStop(job, "checkpoint", { stage: "reporter", reason: "version" });
    const retire = host.retire.bind(host);
    const proof = {
      state: "retired",
      generation: key(job),
      outcome: "exited",
      resourcesDeleted: true,
      startFenced: true,
    } as const;
    // A complete-looking receipt must not override a contradicting inventory.
    host.retire = () => proof;
    eq(w.recover(), false);
    eq(host.active?.id, key(job));
    eq(q.dashboardJobs()[0].retirementWait, "empty");
    host.retire = (id) => {
      retire(id);
      throw Error("reply lost");
    };
    eq(w.recover(), false);
    eq(host.active, undefined);
    eq(q.claim(), null);
    // With an empty inventory, each part of a durable receipt is still required.
    for (
      const invalid of [
        { generation: "2/1" },
        { outcome: "unknown" },
        { resourcesDeleted: false },
        { startFenced: undefined },
        { state: "pending" },
      ]
    ) {
      host.retire = () => ({ ...proof, ...invalid } as Retirement);
      eq(w.recover(), false);
      eq(q.get(1)?.stage, "working");
      eq(q.claim(), null);
    }
    q = restart();
    eq(q.dashboardJobs()[0].retirementWait, "receipt");
    host.retire = retire;
    const s = new Supervisor(q, host);
    eq(s.tick(ready), "stopped");
    eq(q.get(1)?.stage, "reporter");
    eq(q.get(1)?.checkpoint, "checkpoint");
    eq(q.get(2)?.attempt, 0);
  },
);

disk(
  "一覧照合で削除応答が書き換わっても稼働記録との矛盾を保持",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host), job = w.start()!;
    const retire = host.retire.bind(host),
      inventory = host.inventory.bind(host);
    host.retire = (id) => {
      const receipt = retire(id);
      if (receipt.state === "retired") {
        receipt.outcome = "never-started";
        host.inventory = () => {
          receipt.outcome = "exited";
          return inventory();
        };
      }
      return receipt;
    };
    eq(w.stop(job, "saved", { stage: "blocked", reason: "manual" }), false);
    q = restart();
    eq(q.claim(), null);
    host.retire = retire;
    eq(new Worker(q, host).recover(key(job)), true);
    eq(q.get(1)?.stage, "blocked");
  },
);

disk(
  "稼働中の環境を削除して未作成と応答されても再起動をまたぎ QA に進めない",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host);
    const job = w.start()!, id = key(job);
    const retire = host.retire.bind(host);
    host.retire = (generation) => {
      const receipt = retire(generation);
      return { ...receipt, outcome: "never-started" };
    };
    const qa = { stage: "qa", sha: "a".repeat(40) } as const;
    eq(w.stop(job, "saved", qa), false);
    eq(host.active, undefined);
    eq(q.get(1)?.stage, "working");
    eq(q.claim(), null);
    q = restart();
    const next = new Worker(q, host);
    eq(next.recover(id), false);
    eq(q.stopPlan(job)?.next.stage, "qa");
    eq(q.dashboardJobs()[0].retirementWait, "release");
    eq(q.history().some((e) => e.event === "qa"), false);
    host.retire = retire;
    eq(next.recover(id), true);
    eq(q.get(1)?.sha, qa.sha);
    eq(q.get(1)?.stage, "qa");
  },
);

for (
  const plan of [
    { stage: "qa", sha: "b".repeat(40) },
    { stage: "reporter", reason: "version" },
    { stage: "failed", reason: "timeout" },
  ] as const
) {
  disk(
    "稼働記録がない旧世代でも未作成の確認だけで処理を進めない " + plan.stage,
    (q, restart) => {
      const job = q.claim()!, host = new MockGVisor();
      q.prepareStop(job, "legacy", plan);
      host.confirmNeverStarted(key(job));
      q = restart();
      eq(new Worker(q, host).recover(), false);
      eq(q.get(1)?.stage, "working");
      eq(q.get(1)?.failures, 0);
      eq(q.stopPlan(job)?.next.stage, plan.stage);
      eq(q.claim(), null);
    },
  );
}

for (
  const observation of [
    "receipt",
    "inventory",
    "lost-start-reply",
    "partial-exit",
  ]
) {
  disk(
    "保留予定でも稼働を確認した世代の未作成応答は再起動後も拒否 " + observation,
    (q, restart) => {
      const host = new MockGVisor(), s = new Supervisor(q, host);
      if (observation === "receipt" || observation === "lost-start-reply") {
        const start = host.start.bind(host);
        host.start = (id, limits) => {
          const result = start(id, limits);
          if (observation === "lost-start-reply") throw Error("response lost");
          host.inventory = () => ({ state: "idle" });
          return result;
        };
        eq(s.tick(ready), "stopping");
      } else {
        const job = q.claim()!;
        if (observation === "inventory") {
          host.start(key(job), defaults);
          eq(s.tick(ready), "unconfirmed");
        }
        q.prepareStop(job, "saved", { stage: "blocked", reason: "manual" });
        if (observation === "partial-exit") {
          host.retire = (generation) => ({
            state: "retired",
            generation,
            outcome: "exited",
            startFenced: true,
            resourcesDeleted: false,
          } as unknown as Retirement);
          eq(s.tick(ready), "stopping");
        }
      }
      q = restart();
      const recovered = new MockGVisor();
      recovered.confirmNeverStarted("1/1");
      eq(new Supervisor(q, recovered).tick(ready), "stopping");
      eq(q.get(1)?.stage, "working");
      eq(q.claim(), null);
      eq(q.get(2)?.attempt, 0);
    },
  );
}

disk(
  "別接続で得た稼働証拠を解放直前に照合し、次の試行の未作成とは混同しない",
  (q, restart, path) => {
    const first = q.claim()!, host = new MockGVisor();
    q.prepareStop(first, "first", { stage: "blocked", reason: "manual" });
    const observer = new Queue(path);
    let recorded = false;
    try {
      host.retire = (id) => {
        recorded = observer.recordWorkspaceStart(id);
        return {
          state: "retired",
          generation: id,
          outcome: "never-started",
          startFenced: true,
          resourcesDeleted: true,
        };
      };
      eq(new Worker(q, host).recover(), false);
      eq(recorded, true);
      eq(observer.claim(), null);
    } finally {
      observer.close();
    }
    q = restart();
    const confirmed = new MockGVisor();
    confirmed.start(key(first), defaults);
    eq(new Worker(q, confirmed).recover(), true);
    eq(q.resume(1, "change", "manual review"), true);
    const next = q.claim()!;
    eq(key(next), "1/2");
    eq(q.recordWorkspaceStart("1/1"), false);
    confirmed.loseOwner(key(next));
    confirmed.confirmNeverStarted(key(next));
    eq(new Worker(q, confirmed).reconcileOrphan(key(next)), true);
    eq(q.get(1)?.stage, "blocked");
    eq(q.get(1)?.reason, "workspace owner lost");
  },
);

for (const evidence of ["session", "case"]) {
  disk(
    "旧世代の記録で稼働が判明した場合も未作成を拒否 " + evidence,
    (q, restart) => {
      const job = q.claim()!;
      if (evidence === "session") {
        q.saveSession(job, "triage", "session-1", "saved");
      } else eq(q.recordCase(job, "baseline", { synthetic: true }), true);
      q.prepareStop(job, "saved", { stage: "blocked", reason: "manual" });
      q = restart();
      const host = new MockGVisor();
      host.confirmNeverStarted(key(job));
      eq(new Worker(q, host).recover(), false);
      eq(q.get(1)?.stage, "working");
      eq(q.claim(), null);
    },
  );
}

disk(
  "削除確認中に緊急停止が入った場合は古い終了予定を実行しない",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host);
    const job = w.start()!;
    const retire = host.retire.bind(host);
    host.retire = (id) => {
      const result = retire(id);
      q.setMode("emergency");
      return result;
    };
    eq(w.stop(job, "ref", { stage: "reporter", reason: "version" }), false);
    eq(q.get(1)?.stage, "working");
    q = restart();
    host.retire = retire;
    eq(new Worker(q, host).recover(), true);
    eq(q.get(1)?.hold, "interrupted");
    eq(q.get(1)?.checkpoint, "ref");
    eq(q.get(2)?.attempt, 0);
  },
);

disk(
  "仕様矛盾の削除確認待ちで緊急停止しても再起動後に元の判断を要求",
  (q, restart) => {
    const host = new MockGVisor(), w = new Worker(q, host);
    q.note(1, "tabs", "approved", "page/approved", "editor", "approved");
    q.note(1, "tabs", "conflict", "page/conflict", "reviewer", "conflict");
    const records = knowledgeFor(q, "tabs");
    const pair = {
      feature: "tabs",
      approved: records.approved[0].id,
      conflict: records.conflict[0].id,
    };
    const job = w.start()!;
    host.confirm = false;
    eq(holdForConflict(q, w, job, pair, "saved"), "stopping");
    const saved = q.stopPlan(job);
    q.setMode("emergency");
    eq(w.interrupt(), false);
    eq(JSON.stringify(q.stopPlan(job)), JSON.stringify(saved));
    q = restart();
    const s = new Supervisor(q, host);
    host.confirm = true;
    eq(s.tick(ready), "stopped");
    eq(s.tick(ready), "emergency");
    eq(q.get(1)?.checkpoint, "saved");
    eq(q.get(1)?.hold, "spec");
    const principal = { id: "staff", grants: ["decision"] as const };
    eq(decideConflict(q, s.worker, principal, job, pair, 1), false);
    q.setMode("running");
    eq(q.resume(1, "generic", "manual"), false);
    eq(decideConflict(q, s.worker, principal, job, pair, 1), true);
    eq(q.get(1)?.stage, "queued");
  },
);

disk(
  "終了の照合失敗は同じ作業と停止計画に限定し、計画差し替えと解放で消える",
  (q, restart, path) => {
    const host = new MockGVisor();
    const worker = new Worker(q, host);
    const job = worker.start()!;
    q.prepareStop(job, "private-ref", {
      stage: "reporter",
      reason: "private-reason",
    });
    const inventory = host.inventory.bind(host);
    host.inventory = () => {
      throw Error("private-host-error");
    };
    eq(worker.recover(), false);
    const state = q.dashboardJobs()[0];
    eq(state.retirementWait, "inventory");
    eq(JSON.stringify(state).includes("private-"), false);
    q = restart();
    eq(q.dashboardJobs()[0].retirementWait, "inventory");
    const peer = new Queue(path);
    try {
      host.inventory = inventory;
      const retire = host.retire.bind(host);
      host.retire = () => {
        peer.setMode("emergency");
        peer.prepareStop(job, "interrupted", {
          stage: "blocked",
          hold: "interrupted",
          reason: "emergency",
        });
        return { state: "unknown" };
      };
      const recovery = new Worker(q, host);
      eq(recovery.recover(), false);
      eq(q.dashboardJobs()[0].retirementWait, undefined);
      host.retire = retire;
      host.confirm = false;
      eq(recovery.recover(), false);
      eq(q.dashboardJobs()[0].retirementWait, "receipt");
      host.confirm = true;
      eq(recovery.recover(), true);
      eq(q.occupied(), false);
      eq(q.dashboardJobs().some((j) => j.retirementWait), false);
    } finally {
      peer.close();
    }
  },
);
for (const entry of ["command", "peer", "race"] as const) {
  disk(
    "契約枠切れの終了待ち中に緊急停止しても復活確認を省略できない " + entry,
    (q, restart, path) => {
      const host = new MockGVisor(), owner = new Supervisor(q, host);
      eq(owner.tick(ready), "started");
      const job = q.get(1)!;
      host.confirm = false;
      eq(owner.tick({ quotaAvailable: false }), "stopping");
      const plan = q.stopPlan(job)!;
      eq(plan.next.stage === "blocked" && plan.next.hold, "quota");
      eq(q.requestMode("emergency"), true);
      if (entry === "command") eq(owner.worker.interrupt(key(job)), false);
      if (entry === "race") {
        q.prepareStop(job, "other", {
          stage: "blocked",
          hold: "interrupted",
          reason: "emergency",
        });
      }
      q = restart();
      const next = new Supervisor(q, host);
      eq(next.tick(ready), "stopping");
      const interrupted = q.stopPlan(job)!;
      eq(interrupted.ref, plan.ref);
      eq(
        interrupted.next.stage === "blocked" && interrupted.next.hold,
        "interrupted",
      );
      eq(q.requestMode("running"), false);
      host.confirm = true;
      eq(next.tick(ready), "stopped");
      eq(q.get(1)?.hold, "interrupted");
      eq(q.get(1)?.reason, "emergency");
      eq(q.dashboardJobs().find((j) => j.issue === 1)?.quotaPending, true);
      eq(q.get(1)?.checkpoint, plan.ref);
      const restored = { issue: 1, attempt: 1, changeId: "quota-recovered" };
      eq(next.tick({ ...ready, restored }), "emergency");
      eq(q.requestMode("running"), true);
      eq(
        control(q, next.worker, {
          id: "operator",
          grants: ["decision", "view"],
        }, {
          action: "decision",
          issue: 1,
          changeId: restored.changeId,
          reason: "reviewed",
        }),
        false,
      );
      eq(next.tick({ quotaAvailable: false, restored }), "quota");
      eq(
        next.tick({ ...ready, restored: { ...restored, attempt: 2 } }),
        "ignored",
      );
      eq(
        q.confirmInterruptedQuota(
          1,
          1,
          restored.changeId,
          q.modeRevision() - 1,
        ),
        false,
      );
      if (entry === "peer") {
        const peer = new DatabaseSync(path);
        try {
          peer.exec(
            "CREATE TRIGGER fail_quota BEFORE INSERT ON history WHEN NEW.event='quota-restored' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
          );
          let failed = false;
          try {
            next.tick({ ...ready, restored });
          } catch {
            failed = true;
          }
          eq(failed, true);
          eq(q.dashboardJobs().find((j) => j.issue === 1)?.quotaPending, true);
          peer.exec("DROP TRIGGER fail_quota");
        } finally {
          peer.close();
        }
      }
      eq(next.tick({ ...ready, restored }), "quota-confirmed");
      eq(next.tick({ ...ready, restored }), "ignored");
      q = restart();
      eq(q.dashboardJobs().find((j) => j.issue === 1)?.quotaPending, undefined);
      eq(q.get(1)?.hold, "interrupted");
      eq(q.resume(1, restored.changeId, "duplicate"), false);
      eq(q.resume(1, "independent-decision", "reviewed"), true);
      eq(q.history().filter((h) => h.event === "quota-restored").length, 1);
      eq(q.get(1)?.stage, "queued");
      eq(q.get(2)?.attempt, 0);
    },
  );
}
for (const source of ["monitor", "interrupt", "recovery"]) {
  disk(
    "停止予約の破損時は実行を中断し、削除・解放・次の処理を保留 " + source,
    (q, _restart, path) => {
      const host = new MockGVisor(),
        owner = new Supervisor(q, host),
        job = owner.worker.start()!;
      const signal = owner.worker.lifetime(key(job));
      const peer = new DatabaseSync(path);
      try {
        peer.prepare("INSERT INTO stops VALUES(?,?,?)").run(
          1,
          1,
          JSON.stringify({
            ref: "stored",
            next: { stage: "other", reason: "unknown" },
          }),
        );
        if (source !== "monitor") eq(q.requestMode("emergency"), true);
        rejects(
          () =>
            source === "monitor"
              ? owner.recoverPending()
              : source === "interrupt"
              ? owner.worker.interrupt(key(job))
              : owner.worker.recover(key(job)),
          "Invalid saved stop",
        );
        eq(signal.aborted, true);
        eq(host.active?.id, key(job));
        eq(q.occupied(), true);
        eq(q.get(2)?.attempt, 0);
      } finally {
        peer.close();
      }
    },
  );
}

for (const crash of [false, true]) {
  disk(
    "停止保存をSQLiteが拒否した後の復旧と所有者消失 crash=" + crash,
    (q, restart, path) => {
      const host = new MockGVisor(),
        owner = new Supervisor(q, host),
        job = owner.worker.start()!;
      const peer = new DatabaseSync(path);
      try {
        peer.exec(
          "CREATE TRIGGER fail_stop BEFORE INSERT ON stops BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
        );
        let failed = false;
        try {
          owner.tick({ quotaAvailable: false });
        } catch {
          failed = true;
        }
        eq(failed, true);
        eq(owner.worker.lifetime(key(job)).aborted, true);
        eq(q.stopPlan(job), null);
        eq(q.claim(), null);
        peer.exec("DROP TRIGGER fail_stop");
      } finally {
        peer.close();
      }
      host.confirm = false;
      if (!crash) {
        let refused = false;
        try {
          owner.worker.stop(job, "late", { stage: "qa", sha: "a".repeat(40) });
        } catch {
          refused = true;
        }
        eq(refused, true);
        eq(owner.recoverPending(), "stopping");
      }
      q = restart();
      const next = new Supervisor(q, host);
      if (crash) {
        eq(next.tick(ready), "unconfirmed");
        eq(next.worker.reconcileOrphan(key(job)), false);
        eq(q.stopPlan(job), null);
        host.loseOwner(key(job));
        eq(next.worker.reconcileOrphan(key(job)), false);
      }
      eq(q.claim(), null);
      eq(q.get(2)?.attempt, 0);
      host.confirm = true;
      eq(next.recoverPending(), "stopped");
      eq(q.get(1)?.stage, "blocked");
      eq(
        q.get(1)?.reason,
        crash ? "workspace owner lost" : "contract quota exhausted",
      );
      eq(host.active, undefined);
    },
  );
}
