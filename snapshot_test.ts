import { channelReceiver, initializeChannel } from "./manager_channel.ts";
import { dashboardApi } from "./dashboard.ts";
import { DatabaseSync } from "node:sqlite";
import { initializeManager, WorkspaceManager } from "./workspace_manager.ts";
import { profile } from "./testing/manager_process.ts";
import { ManagedSandbox, managementHandler } from "./managed_sandbox.ts";
import { MockGVisor, Worker } from "./worker.ts";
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
  function changeCopy(path: string, sql: string) {
    const changed = new DatabaseSync(path);
    try {
      changed.exec(sql);
    } finally {
      changed.close();
    }
  }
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
    const channel = dir + "/channel";
    const wire = new DatabaseSync(channel);
    try {
      initializeChannel(wire, binding);
      const verify = () =>
        inspectSnapshot(
          live.path,
          live.digest,
          before,
          copy(channel, crypto.randomUUID()),
        );
      check(!verify());
      channelReceiver(wire, runtime);
      const clear = verify();
      check(clear?.workspaces?.channelChecked && !clear.releaseAllowed);
      const prior = copy(channel, "-original");
      const file = dir + "/binding.json";
      Deno.writeTextFileSync(file, JSON.stringify(binding));
      const registration = { path: file, digest: snapshotDigest(file) };
      const registered = () =>
        inspectSnapshot(live.path, live.digest, before, prior, registration);
      check(
        registered()?.workspaces?.registrationChecked &&
          !registered()?.releaseAllowed,
      );
      check(
        !inspectSnapshot(
          live.path,
          live.digest,
          before,
          undefined,
          registration,
        ),
      );
      Deno.writeTextFileSync(file, JSON.stringify(binding, null, 2));
      check(!registered());
      for (
        const changed of [
          { ...binding, lineage: crypto.randomUUID() },
          { ...binding, profile: { ...profile, uid: profile.uid + 1 } },
          {
            ...binding,
            profile: {
              ...profile,
              limits: { ...profile.limits, cpu: profile.limits.cpu / 2 },
            },
          },
        ]
      ) {
        Deno.writeTextFileSync(file, JSON.stringify(changed));
        registration.digest = snapshotDigest(file);
        check(!registered());
      }
      Deno.writeTextFileSync(file, JSON.stringify(binding));
      registration.digest = snapshotDigest(file);
      check(registered()?.workspaces?.registrationChecked);
      check(!inspectSnapshot(live.path, live.digest, undefined, prior));
      wire.prepare("INSERT INTO channel_inventory_hold VALUES(1,?)").run(
        binding.lineage,
      );
      check(!verify());
      wire.exec(
        "DELETE FROM channel_inventory_hold; INSERT INTO channel_frame VALUES(1,'old',1,x'00','claimed',NULL)",
      );
      check(!verify());
      wire.exec("UPDATE channel_frame SET phase='answered',response=x'00'");
      check(!verify());
      wire.exec("DELETE FROM channel_frame");
      wire.prepare("UPDATE channel_identity SET lineage=?").run(
        crypto.randomUUID(),
      );
      check(!verify());
      check(
        !inspectSnapshot(live.path, live.digest, before, {
          path: channel,
          digest: prior.digest,
        }),
      );
    } finally {
      wire.close();
    }
    const state = inspectSnapshot(live.path, live.digest, before);
    check(
      state?.workspaces?.pending === 1 && !state.releaseAllowed &&
        state.workspaces.unapplied === 0,
    );
    const drift = copy(mp, "drift");
    const old = new DatabaseSync(drift.path);
    try {
      const inspectChange = (sql: string, label: string) => {
        const { path } = copy(mp, label);
        changeCopy(path, sql);
        return inspectSnapshot(live.path, live.digest, {
          path,
          digest: snapshotDigest(path),
        });
      };
      check(
        !inspectChange(
          "UPDATE manager_identity SET profile='{}'",
          "bad-profile",
        ),
      );
      check(
        !inspectChange(
          `UPDATE manager_identity SET profile='{"uid":9999,'||substr(profile,2)`,
          "repeated-uid",
        ),
      );
      check(
        !inspectChange("UPDATE manager_identity SET untracked=1", "untracked"),
      );
      check(
        inspectChange(
          "ALTER TABLE manager_identity DROP COLUMN untracked",
          "old-identity",
        )?.workspaces?.pending === 1,
      );
      const deleting = inspectChange(
        "UPDATE manager_slots SET phase='retiring',retirement_revision=2",
        "deleting",
      );
      check(
        inspectChange(
          "ALTER TABLE manager_slots DROP COLUMN retirement_revision",
          "prior-revision",
        )?.workspaces?.pending === 1,
      );
      check(
        deleting?.workspaces?.retiring === 1 &&
          deleting.workspaces.pending === 1 &&
          deleting.workspaces.unapplied === 0,
      );
      for (
        const [label, change] of [
          ["no-observation", "observed=0,elapsed=0"],
          ["wrong-observation", "observed=2,elapsed=0"],
          ["unseen", "phase='creating',observed=0,elapsed=0"],
          ["not-revoked", "phase='fenced',revoked=0"],
          ["bad-revocation", "revoked=2"],
          ["revision-live", "retirement_revision=1"],
          ["revision-negative", "phase='retiring',retirement_revision=-1"],
          ["revision-fraction", "phase='retiring',retirement_revision=1.5"],
        ]
      ) check(!inspectChange("UPDATE manager_slots SET " + change, label));
      const fenced = inspectChange(
        "UPDATE manager_slots SET phase='fenced',revoked=1",
        "fenced",
      );
      check(fenced?.workspaces?.restricted === 1 && !fenced.releaseAllowed);
      const revoked = inspectChange(
        "UPDATE manager_slots SET revoked=1",
        "revoked",
      );
      check(revoked?.workspaces?.restricted === 1 && !revoked.releaseAllowed);
      old.exec("UPDATE manager_slots SET profile_mismatch=1");
      const restricted = inspectSnapshot(
        live.path,
        live.digest,
        copy(drift.path, "-changed"),
      );
      check(
        restricted?.workspaces?.restricted === 1 && !restricted.releaseAllowed,
      );
      old.exec(
        "UPDATE manager_slots SET profile_mismatch=0,measurement_pending=1",
      );
      const incomplete = inspectSnapshot(
        live.path,
        live.digest,
        copy(drift.path, "-pending"),
      );
      check(
        incomplete?.workspaces?.restricted === 1 &&
          incomplete.workspaces.pending === 1 && !incomplete.releaseAllowed,
      );
      old.exec("ALTER TABLE manager_slots DROP COLUMN profile_mismatch");
      check(
        !inspectSnapshot(live.path, live.digest, copy(drift.path, "-legacy")),
      );
    } finally {
      old.close();
    }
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
    // Simulate an older copy without explicit start markers. A claim and
    // manager can agree on non-creation yet contradict prior work.
    const legacyQueue = copy(qp, "-legacy"), legacyHost = copy(mp, "-legacy");
    const legacyResult = () =>
      inspectSnapshot(legacyQueue.path, snapshotDigest(legacyQueue.path), {
        path: legacyHost.path,
        digest: snapshotDigest(legacyHost.path),
      });
    changeCopy(
      legacyQueue.path,
      "DELETE FROM workspace_starts; UPDATE managed_claims SET outcome='never-started'",
    );
    changeCopy(
      legacyHost.path,
      "UPDATE manager_slots SET observed=0,elapsed=0,restriction=NULL,outcome='never-started'",
    );
    check(legacyResult()?.workspaces?.retired === 1);
    changeCopy(
      legacyHost.path,
      "UPDATE manager_slots SET retirement_revision=1",
    );
    check(!legacyResult());
    changeCopy(
      legacyHost.path,
      "UPDATE manager_slots SET retirement_revision=0",
    );
    changeCopy(
      legacyQueue.path,
      "INSERT INTO sessions VALUES(87651,'verify','synthetic','fixture',1)",
    );
    check(!legacyResult());
    changeCopy(
      legacyQueue.path,
      "DELETE FROM sessions; INSERT INTO case_records VALUES(87651,1,'fixture','{}')",
    );
    check(!legacyResult());
    changeCopy(legacyQueue.path, "UPDATE case_records SET issue=87652");
    check(legacyResult()?.workspaces?.retired === 1);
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

Deno.test("隔離コピーの巡回位置は件数だけを返し、未導入と部分欠落を区別する", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  try {
    const q = new Queue(path);
    try {
      check(q.progress.advance(q.progress.read("answers")!, 871234));
      check(q.progress.advance(q.progress.read("backlog")!, 2));
    } finally {
      q.close();
    }
    const inspect = () => {
      const before = snapshotDigest(path);
      const result = inspectSnapshot(path, before);
      check(snapshotDigest(path) === before);
      return result;
    };
    const state = inspect();
    check(
      state?.partialSweeps === 2 && !JSON.stringify(state).includes("871234"),
    );
    const change = (sql: string) => {
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    change(
      "UPDATE service_progress SET through=871233 WHERE service='answers'",
    );
    check(inspect() === null);
    change(
      "UPDATE service_progress SET through=NULL WHERE service='answers'; UPDATE service_progress SET through=5 WHERE service='backlog'",
    );
    check(inspect() === null);
    change("ALTER TABLE service_progress DROP COLUMN through");
    check(inspect()?.partialSweeps === 2);
    for (
      const bad of [
        '{"turns":4,"after":1,"until":3}',
        '{"turns":1,"after":0,"until":null}',
        '{"turns":4,"after":1,"until":null}',
        '{"turns":4,"after":2,"until":2}',
        '{"turns":5,"after":1,"until":2}',
      ]
    ) {
      change(
        `UPDATE service_progress SET revisit='${bad}' WHERE service='backlog'`,
      );
      check(inspect() === null);
    }
    change("ALTER TABLE service_progress DROP COLUMN revisit");
    check(inspect()?.partialSweeps === 2);
    change(
      "DELETE FROM service_progress WHERE service IN ('transitions','reassessments')",
    );
    check(inspect() === null);
    const upgraded = new Queue(path);
    try {
      check(upgraded.progress.read("answers")?.position === 871234);
      check(upgraded.progress.page("backlog")?.visit === 2);
      const older = upgraded.progress.page("answers")!;
      check(older.through === null && older.position === 871234);
      check(upgraded.progress.advance(older, 871235));
      check(upgraded.progress.read("answers")?.through === 871235);
      for (const service of ["transitions", "reassessments"] as const) {
        const initial = upgraded.progress.read(service)!;
        check(initial.position === 0 && initial.revision === 0);
        check(upgraded.progress.advance(initial, 914357));
      }
    } finally {
      upgraded.close();
    }
    const after = inspect();
    check(
      after?.partialSweeps === 4 && !JSON.stringify(after).includes("914357"),
    );
    change("UPDATE service_progress SET position=0 WHERE service='backlog'");
    check(inspect() === null);
    change(
      "UPDATE service_progress SET position=2 WHERE service='backlog'; DELETE FROM service_progress WHERE service='answers'",
    );
    check(inspect() === null);
    change("DROP TABLE service_progress");
    check(inspect()?.partialSweeps === null);
  } finally {
    Deno.removeSync(path);
  }
});
Deno.test("隔離コピーで終了待ちと別の終了を区別し、紐付けの欠落は検査失敗とする", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  try {
    const q = new Queue(path);
    try {
      for (const issue of [1, 2, 3]) {
        const opening = {
          issue,
          delivery: "opening-" + issue,
          action: "opened",
          state: "open",
          assigned: false,
          updatedAt: "2026-01-01T00:00:00Z",
        } as const;
        check(q.github.observe(opening));
        check(
          q.github.confirm(issue, 1, "normal", {
            ...opening,
            author: "User",
          }) === "queued",
        );
        const at = "2026-01-01T00:00:04Z", closedAt = "2026-01-01T00:00:01Z";
        check(
          q.github.followups.observe(
            {
              issue,
              reporter: 345678,
              comment: 456789 + issue,
              created: at,
              updated: at,
              seen: at,
              delivery: "comment-" + issue,
              action: "created",
              eligible: true,
            },
            true,
            closedAt,
          ),
        );
        if (issue !== 1) {
          check(
            q.github.observe({
              ...opening,
              delivery: "close-" + issue,
              state: "closed",
              action: "closed",
              updatedAt: issue === 2 ? closedAt : "2026-01-01T00:00:02Z",
            }),
          );
        }
      }
    } finally {
      q.close();
    }
    const digest = snapshotDigest(path);
    const result = inspectSnapshot(path, digest);
    check(
      result?.earlyFollowups?.awaitingClosure === 1 &&
        result.earlyFollowups.unmatched === 1 &&
        result.earlyFollowups.unconfirmedIssues === 1,
    );
    check(
      snapshotDigest(path) === digest &&
        !JSON.stringify(result).includes("345678") &&
        !JSON.stringify(result).includes("456790"),
    );
    const change = (sql: string) => {
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      return inspectSnapshot(path, snapshotDigest(path));
    };
    check(
      change("INSERT INTO github_followup_conflicts VALUES(456790)") === null,
    );
    check(
      change(
        "DELETE FROM github_followup_conflicts; INSERT INTO github_followup_conflicts VALUES(999)",
      ) === null,
    );
    check(
      change(
        "DELETE FROM github_followup_conflicts; UPDATE github_followups SET eligible=0 WHERE issue=1; INSERT INTO github_followup_conflicts VALUES(456790)",
      )?.earlyFollowups?.unmatched === 2,
    );
    check(
      change(
        "DELETE FROM github_followup_conflicts; UPDATE github_followups SET eligible=1 WHERE issue=1",
      )?.earlyFollowups
        ?.awaitingClosure === 1,
    );
    const added = change(`
      INSERT INTO github_followups SELECT 999,issue,intake,reporter,created,updated,seen,version,eligible,deleted
        FROM github_followups WHERE issue=1;
      INSERT INTO github_early_followups SELECT 999,issue,prior,closed_at
        FROM github_early_followups WHERE issue=1;`);
    check(
      added?.earlyFollowups?.awaitingClosure === 2 &&
        added.earlyFollowups.unconfirmedIssues === 1,
    );
    const deleted = change(
      "UPDATE github_followups SET deleted=1, eligible=0 WHERE issue=1",
    );
    check(
      deleted?.earlyFollowups?.awaitingClosure === 0 &&
        deleted.earlyFollowups.unconfirmedIssues === 1,
    );
    check(
      change(
        "UPDATE github_early_followups SET closed_at='2026-00-99T00:00:00Z' WHERE issue=1",
      ) === null,
    );
    check(change("DELETE FROM github_early_followups WHERE issue=1") === null);
    check(change("DROP TABLE github_early_followups") === null);
    check(change("DROP TABLE github_followup_closures") === null);
    check(change("DELETE FROM github_followups WHERE intake=0") === null);
    // A genuine old schema does not have the conflict ledger either.
    check(
      change("DROP TABLE github_followup_conflicts")?.earlyFollowups === null,
    );
  } finally {
    Deno.removeSync(path);
  }
});
Deno.test("復旧判断用の終了記録を過去の停止時点まで照合し、世代交代後の案件や旧版を区別する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    host = Object.assign(new MockGVisor(), { lineage: crypto.randomUUID() });
  const inspect = (sql?: string) => {
    const copy = path + "-copy";
    Deno.copyFileSync(path, copy);
    try {
      if (sql) {
        const peer = new DatabaseSync(copy);
        try {
          peer.exec(sql);
        } finally {
          peer.close();
        }
      }
      const digest = snapshotDigest(copy),
        result = inspectSnapshot(copy, digest);
      check(
        snapshotDigest(copy) === digest &&
          !JSON.stringify(result).includes(host.lineage) &&
          !JSON.stringify(result).includes("private"),
      );
      return result;
    } finally {
      Deno.removeSync(copy);
    }
  };
  try {
    q.receive(opened(1));
    const w = new Worker(q, host);
    const job = w.start()!;
    check(
      w.stop(job, "private-checkpoint", {
        stage: "blocked",
        reason: "role preparation timed out",
        hold: "interrupted",
      }),
    );
    check(inspect()?.retirements?.verified === 1);
    check(
      inspect("DELETE FROM workspace_retirements")?.retirements?.unconfirmed ===
        1,
    );
    check(inspect("DROP TABLE workspace_retirements")?.retirements === null);
    for (
      const sql of [
        "UPDATE jobs SET checkpoint='other'",
        "UPDATE workspace_manager_binding SET lineage='other'",
        "UPDATE workspace_retirements SET digest='other'",
        "DELETE FROM workspace_starts",
        "UPDATE managed_claims SET outcome='never-started'",
        "DELETE FROM operations WHERE target='jira' AND event='blocked'",
        "UPDATE operations SET payload=json_set(payload,'$.job.failures',9) WHERE target='discord' AND event='blocked'",
        "DELETE FROM history WHERE event='blocked'",
        "DELETE FROM managed_claims",
      ]
    ) check(inspect(sql) === null);
    const origin = "https://dashboard.invalid";
    const api = dashboardApi({
      origin,
      queue: q,
      worker: "supervised",
      identify: () => ({ id: "operator", grants: ["view", "decision"] }),
    });
    const res = await api(
      new Request(origin + "/api", {
        method: "POST",
        headers: {
          origin,
          "Content-Type": "text/plain",
          "X-Steward-Command": crypto.randomUUID(),
          "X-Steward-Revision": String(q.revision(1)),
        },
        body: "/restore #1 " + q.workspaceReview(1)!.source + " 照合済み",
      }),
    );
    check(res.status === 200);
    const next = w.start()!;
    check(
      next.attempt === 2 &&
        w.stop(next, "private-new", {
          stage: "blocked",
          reason: "workspace deadline exceeded",
        }),
    );
    const state = inspect();
    check(
      state?.retirements?.verified === 2 &&
        state.retirements.unconfirmed === 0 && !state.releaseAllowed,
    );
    check(
      !inspect(
        "UPDATE workspace_retirements SET digest='other' WHERE generation='1/1'",
      ),
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("QA 復元検査は未完の一覧、既知の不合格と再試行を区別し、矛盾した試行を拒否", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const target = {
    repositoryId: 7,
    workflowId: 11,
    pr: 1,
    sha: "a".repeat(40),
  };
  const read = () => {
    const digest = snapshotDigest(path);
    const result = inspectSnapshot(path, digest);
    check(snapshotDigest(path) === digest);
    return result;
  };
  const mutate = (sql: string) => {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  try {
    let q = new Queue(path);
    try {
      check(
        !q.observeWorkflowAttempts(
          target,
          new Map([[22, 2]]),
          2,
          new Set([22]),
        ),
      );
    } finally {
      q.close();
    }
    const partial = read();
    check(
      partial?.workflows.partialListings === 1 &&
        partial.workflows.runs === 1 && partial.workflows.nonpassing === 1 &&
        !partial.releaseAllowed,
    );
    check(!JSON.stringify(partial).includes(target.sha));
    q = new Queue(path);
    try {
      check(q.observeWorkflowAttempts(target, new Map([[22, 3], [21, 1]])));
    } finally {
      q.close();
    }
    const resumed = read()?.workflows;
    check(
      resumed?.nonpassing === 0 && resumed.recordedNonpassing === 1 &&
        resumed.partialListings === 0 && resumed.runs === 2,
    );
    mutate("UPDATE workflow_nonpassing SET attempt=4");
    check(!read());
    mutate("UPDATE workflow_nonpassing SET attempt=2,run=99");
    check(!read());
    mutate(
      "UPDATE workflow_nonpassing SET run=22; DELETE FROM workflow_run_counts",
    );
    check(!read());
    mutate(
      "INSERT INTO workflow_run_counts SELECT repository,workflow,pr,sha,count(*) FROM workflow_attempts GROUP BY repository,workflow,pr,sha",
    );
    check(read()?.workflows.recordedNonpassing === 1);
    mutate("DROP TABLE workflow_nonpassing");
    check(!read());
  } finally {
    Deno.removeSync(path);
  }
});
