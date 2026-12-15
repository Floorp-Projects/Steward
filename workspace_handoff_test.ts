import { dashboardApi } from "./dashboard.ts";
import { inspectCheckpoints } from "./checkpoint_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import { DatabaseSync } from "node:sqlite";
import { Checkpoints } from "./checkpoints.ts";
import { opened, sample } from "./demo.ts";
import { Queue } from "./queue.ts";
import { runRoleFlow } from "./role_flow.ts";
import {
  driverFixture,
  evidence,
  fake,
  modelOutput,
} from "./testing/role_fixture.ts";
import { key, MockGVisor, Worker } from "./worker.ts";
import type { WorkspaceHandoff } from "./workspace_handoff.ts";

const lineage = crypto.randomUUID();
const base = "b".repeat(40);
const change = Uint8Array.of(0, 17, 0, 255);
const plan = {
  approval: 23,
  next: "synthetic next step",
  condition: "synthetic condition",
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Workspace handoff assertion failed");
}

function setup(
  manager: string | null = lineage,
  path = ":memory:",
  data = ":memory:",
) {
  const q = new Queue(path), store = new Checkpoints(data);
  const host = Object.assign(
      new MockGVisor(),
      manager ? { lineage: manager } : {},
    ),
    worker = new Worker(q, host);
  const { driver, prompts, loaded } = driverFixture();
  const installs: Parameters<WorkspaceHandoff["install"]>[0][] = [];
  const observed: string[] = [], calls: string[] = [];
  const bytes = change.slice();
  let latest: typeof installs[number] | undefined;
  const handoff: WorkspaceHandoff = {
    lineage,
    maxBytes: 100,
    store,
    capture(origin) {
      check(host.active?.id === origin.source && origin.sha === sample.sha);
      check(host.active.files.get("approved") === change.toHex());
      return Promise.resolve({ ...origin, base, bytes });
    },
    review(request) {
      check(request.lineage === lineage && request.author === 3);
      return Promise.resolve({
        ...request,
        ...plan,
        approved: true,
        eligible: request.destination !== null,
        validUntil: Date.now() + 60000,
      });
    },
    async inspect(destination) {
      check(host.active?.id === destination.generation);
      if (!host.active.files.size) return { ...destination, state: "clean" };
      check(latest && host.active.files.size === 1);
      const effective = Uint8Array.fromHex(host.active.files.get("approved")!);
      const hash = await crypto.subtle.digest("SHA-256", effective);
      return {
        ...latest,
        state: "restored",
        digest: "sha256:" + new Uint8Array(hash).toHex(),
      };
    },
    install(target, bytes) {
      check(host.active?.id === target.generation && !host.active.files.size);
      installs.push(target);
      latest = target;
      host.active.files.set("approved", bytes.toHex());
      return Promise.resolve();
    },
  };
  driver.handoff = handoff;
  driver.open = ({ issue, attempt, role }) => {
    const generation = issue + "/" + attempt;
    check(host.active?.id === generation);
    calls.push(generation + "/" + role);
    if (role === "triage") {
      observed.push([...host.active.files.values()].join());
    }
    // The previous external ACP session is gone. Only reviewed continuity is available.
    return fake(generation + "/" + role, prompts, loaded, false);
  };
  driver.inspect = (request) => {
    if (request.role === "implement") {
      host.active!.files.set("approved", change.toHex());
      host.active!.files.set("unrelated", "unrelated synthetic file");
    }
    return Promise.resolve(evidence(request));
  };
  q.receive(opened(7));
  const first = worker.start()!;
  return {
    q,
    store,
    host,
    worker,
    first,
    handoff,
    driver,
    installs,
    prompts,
    loaded,
    calls,
    observed,
    bytes,
    close() {
      store.close();
      q.close();
    },
  };
}

type Setup = ReturnType<typeof setup>;
function retry(q: Queue, sha = sample.sha) {
  q.expect(7, sha, sample.run);
  check(q.result(7, { ...sample, sha, qa: "failed" }) === "queued");
}
async function saved(s: Setup) {
  const { q, worker, first, driver } = s;
  check(await runRoleFlow(q, worker, first, driver) === "qa");
  check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/sha256:"));
  check(worker.inventory().state === "idle");
}

Deno.test("受入02 変更を保存しAのQA待ち中にBだけ稼働、セッション喪失後も新世代のAにだけ復元", async () => {
  const s = setup();
  const { q, host, worker, observed, prompts, driver, installs, bytes } = s;
  try {
    check(q.receive(opened(8)));
    await saved(s);
    const b = worker.start()!;
    check(key(b) === "8/1" && !worker.start());
    retry(q);
    check(!worker.start() && host.active?.id === "8/1");
    check(await runRoleFlow(q, worker, b, driver) === "qa");
    check(!installs.length && observed.join() === ",");
    check(
      !prompts.join().includes(plan.next) &&
        !prompts.join().includes("unrelated"),
    );
    const restarted = new Worker(q, host), next = restarted.start()!;
    check(key(next) === "7/2" && !restarted.start());
    const initialPrompts = prompts.length;
    const install = s.handoff.install;
    s.handoff.install = async (...args) => {
      await install(...args);
      throw Error("Synthetic missing receipt");
    };
    check(await runRoleFlow(q, restarted, next, driver) === "qa");
    check(
      installs.map((i) => i.source + "->" + i.generation).join() === "7/1->7/2",
    );
    check(
      observed.at(-1) === change.toHex() && bytes.toHex() === change.toHex(),
    );
    check(
      !s.loaded.length &&
        prompts.slice(initialPrompts).every((p) =>
          p.includes(plan.next) && p.includes(plan.condition) &&
          p.includes(sample.sha) &&
          !p.includes(modelOutput) && !p.includes("unrelated")
        ),
    );
    check(
      !JSON.stringify([q.history(), q.outbox.pending()]).includes(plan.next),
    );
    check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/2/implement/"));
    check(q.get(8)?.checkpoint?.startsWith("checkpoint/8/1/implement/"));
    check(restarted.inventory().state === "idle");
  } finally {
    s.close();
  }
});

Deno.test("独立した保存審査の証明と対象コミットを必須とし、不整合時は審査・QAへ進めない", async () => {
  for (
    const scenario of [
      "owner",
      "commit",
      "size",
      "digest",
      "next",
      "expiry",
      "cancelled",
      "revision",
    ]
  ) {
    const s = setup();
    const { q, worker, first, driver, handoff, calls } = s;
    try {
      const capture = handoff.capture, review = handoff.review;
      handoff.capture = async (...args) => ({
        ...await capture(...args),
        ...(scenario === "owner" && { source: "8/1" }),
        ...(scenario === "commit" && { sha: "c".repeat(40) }),
        ...(scenario === "size" && { bytes: new Uint8Array(101) }),
      });
      handoff.review = async (...args) => {
        const result = await review(...args);
        if (scenario === "cancelled") q.requestMode("emergency");
        if (scenario === "revision") {
          q.requestMode("paused");
          q.requestMode("running");
        }
        return {
          ...result,
          ...(scenario === "digest" && { digest: "other" }),
          ...(scenario === "next" && { next: " " }),
          ...(scenario === "expiry" && { validUntil: Date.now() - 1 }),
        };
      };
      await runRoleFlow(q, worker, first, driver);
      check(q.get(7)?.stage !== "qa" && calls.at(-1) === "7/1/implement");
      check(!q.sessions().some((s) => String(s.ref).startsWith("checkpoint/")));
      check(!q.caseRecord(first, "proposal"));
    } finally {
      s.close();
    }
  }
});

Deno.test("保存後に利用枠切れとなっても、枠が復活して承認を再確認するまで再開しない", async () => {
  const s = setup();
  const { q, worker, first, driver, installs } = s;
  try {
    driver.quotaAvailable = (r) => r.role !== "verify";
    check(await runRoleFlow(q, worker, first, driver) === "blocked");
    check(q.get(7)?.hold === "quota" && !worker.start());
    check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/"));
    check(q.resume(7, "signal/1", "quota restored"));
    driver.quotaAvailable = () => true;
    check(await runRoleFlow(q, worker, worker.start()!, driver) === "qa");
    check(installs.length === 1 && installs[0].source === "7/1");
  } finally {
    s.close();
  }
});

Deno.test("作業管理先の不一致・未登録では保存元の読み出しも担当起動も行わない", async () => {
  for (const manager of [crypto.randomUUID(), null]) {
    const s = setup(manager);
    try {
      let captured = false;
      const capture = s.handoff.capture;
      s.handoff.capture = (...args) => {
        captured = true;
        return capture(...args);
      };
      await runRoleFlow(s.q, s.worker, s.first, s.driver);
      check(!captured && !s.calls.length && !s.installs.length);
      check(s.q.get(7)?.stage === "blocked");
    } finally {
      s.close();
    }
  }
});

Deno.test("審査中に設定が別の管理先に変われば成果を投入せず前回の保存を維持", async () => {
  const s = setup();
  try {
    await saved(s);
    const prior = s.q.get(7)?.checkpoint;
    retry(s.q);
    const next = s.worker.start()!;
    const review = s.handoff.review;
    s.handoff.review = async (...args) => {
      const result = await review(...args);
      s.handoff.lineage = crypto.randomUUID();
      return result;
    };
    const count = s.calls.length;
    await runRoleFlow(s.q, s.worker, next, s.driver);
    check(!s.installs.length && s.calls.length === count);
    check(s.q.get(7)?.stage === "blocked" && s.q.get(7)?.checkpoint === prior);
  } finally {
    s.close();
  }
});

Deno.test("保存済みでも復元元の起動・終了証拠が欠けたコピーから読み出さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (
    const change of [
      "UPDATE sessions SET session='different' WHERE issue=7 AND role='implement'",
      "DELETE FROM published_changes WHERE issue=7",
      "UPDATE published_changes SET session='unrelated' WHERE issue=7",
      "UPDATE published_changes SET ref='other' WHERE issue=7",
      "DELETE FROM workspace_starts WHERE issue=7 AND attempt=1",
      "DELETE FROM managed_claims WHERE generation='7/1'",
      "UPDATE managed_claims SET outcome='never-started' WHERE generation='7/1'",
      "DELETE FROM workspace_starts WHERE issue=7 AND attempt=2",
    ]
  ) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const s = setup(lineage, path), peer = new DatabaseSync(path);
    try {
      await saved(s);
      const prior = s.q.get(7)?.checkpoint;
      retry(s.q);
      const next = s.worker.start()!;
      peer.exec(change);
      let reads = 0;
      const restore = s.store.restore.bind(s.store);
      s.store.restore = (...args) => {
        reads++;
        return restore(...args);
      };
      await runRoleFlow(s.q, s.worker, next, s.driver);
      check(
        !reads && !s.installs.length && s.q.get(7)?.stage === "blocked" &&
          s.q.get(7)?.checkpoint === prior,
      );
      // An in-memory start observation cannot replace a missing durable row.
      check(!s.q.workspaceReview(7));
    } finally {
      peer.close();
      s.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("再試行中に実装担当の会話だけが更新されても、次の世代で承認済みの保存元を復元", async () => {
  const s = setup();
  const { q, worker, driver, installs } = s;
  try {
    await saved(s);
    const checkpoint = q.get(7)?.checkpoint;
    retry(q);
    const second = worker.start()!;
    const inspect = driver.inspect;
    driver.inspect = (r, signal) => {
      if (r.role === "implement") throw Error("inspection interrupted");
      return inspect(r, signal);
    };
    check(await runRoleFlow(q, worker, second, driver) === "blocked");
    check(q.sessions().find((r) => r.role === "implement")?.attempt === 2);
    check(q.get(7)?.checkpoint === checkpoint);
    check(q.resume(7, "inspection-back", "restored inspection"));
    driver.inspect = inspect;
    const restarted = new Worker(q, s.host);
    const third = restarted.start()!;
    check(await runRoleFlow(q, restarted, third, driver) === "qa");
    check(
      installs.map((i) => i.source + ">" + i.generation).join() ===
        "7/1>7/2,7/1>7/3",
    );
    check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/3/implement/"));
  } finally {
    s.close();
  }
});

Deno.test("保存直後の監視停止で古い作業参照に巻き戻さず、再起動後も保存済み成果から再開", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" }),
    data = Deno.makeTempFileSync({ dir: ".test" });
  const s = setup(lineage, path, data);
  const { q, worker, first, driver, installs } = s;
  try {
    try {
      const save = s.store.save.bind(s.store);
      s.store.save = async (...args) => {
        const ref = await save(...args);
        q.requestMode("emergency");
        check(worker.interrupt("7/1"));
        return ref;
      };
      await runRoleFlow(q, worker, first, driver);
      check(q.get(7)?.stage === "blocked");
      check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/"));
    } finally {
      s.close();
    }
    const reopened = new Queue(path), artifacts = new Checkpoints(data);
    try {
      s.handoff.store = artifacts;
      reopened.setMode("running");
      check(reopened.resume(7, "restart", "reviewed restart"));
      const restarted = new Worker(reopened, s.host);
      check(
        await runRoleFlow(reopened, restarted, restarted.start()!, driver) ===
          "qa",
      );
      check(installs.length === 1 && installs[0].source === "7/1");
    } finally {
      reopened.close();
      artifacts.close();
    }
  } finally {
    Deno.removeSync(path);
    Deno.removeSync(data);
  }
});

Deno.test("復元用のキューと成果のコピーを両方向に照合し、不一致時に投入せず内容も表示しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" }),
    qp = dir + "/queue",
    cp = dir + "/changes";
  const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
  const inspect = (q = qp, c = cp) => inspectCheckpoints(copy(q), copy(c));
  try {
    const s = setup(lineage, qp, cp);
    try {
      await saved(s);
      retry(s.q);
      check(
        await runRoleFlow(s.q, s.worker, s.worker.start()!, s.driver) === "qa",
      );
    } finally {
      s.close();
    }
    const expected = await inspect();
    check(
      expected?.published === 2 && expected.current === 1 &&
        expected.unlinked === 0 && !expected.releaseAllowed,
    );
    check(
      !JSON.stringify(expected).includes(lineage) &&
        !JSON.stringify(expected).includes(plan.next),
    );
    for (
      const [file, sql] of [
        [qp, "UPDATE sessions SET session='different' WHERE role='implement'"],
        [qp, "UPDATE managed_claims SET outcome=NULL WHERE generation='7/2'"],
        [qp, "DELETE FROM workspace_starts WHERE attempt=1"],
        [
          qp,
          "UPDATE published_changes SET session='different' WHERE attempt=1",
        ],
        [qp, "UPDATE workspace_manager_binding SET lineage='other'"],
        [
          qp,
          "UPDATE jobs SET checkpoint=(SELECT ref FROM published_changes WHERE attempt=1)",
        ],
        [qp, "DELETE FROM published_changes WHERE attempt=2"],
        [cp, "UPDATE checkpoints SET bytes=x'010203' WHERE attempt=1"],
        [cp, "DELETE FROM checkpoints WHERE attempt=2"],
      ]
    ) {
      const tmp = Deno.makeTempFileSync({ dir });
      Deno.copyFileSync(file, tmp);
      const db = new DatabaseSync(tmp);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      check(
        await inspect(file === qp ? tmp : qp, file === cp ? tmp : cp) === null,
      );
    }
    const db = new DatabaseSync(qp);
    try {
      db.exec("DELETE FROM published_changes WHERE attempt=1");
    } finally {
      db.close();
    }
    const pending = await inspect();
    check(pending?.unlinked === 1 && !pending.releaseAllowed);
  } finally {
    for (const file of Deno.readDirSync(dir)) {
      if (file.isFile) Deno.removeSync(dir + "/" + file.name);
    }
    Deno.removeSync(dir);
  }
});
for (const revoked of [false, true]) {
  Deno.test(
    "監視担当喪失後の画面判断と成果の再審査を分離 " +
      (revoked ? "承認失効" : "復元"),
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" }),
        data = Deno.makeTempFileSync({ dir: ".test" });
      const s = setup(lineage, path, data);
      try {
        try {
          const save = s.store.save.bind(s.store);
          s.store.save = async (...args) => {
            const ref = await save(...args);
            s.host.loseOwner("7/1");
            check(new Worker(s.q, s.host).reconcileOrphan("7/1"));
            return ref;
          };
          await runRoleFlow(s.q, s.worker, s.first, s.driver);
          check(
            s.q.workspaceReview(7)?.kind === "lost" &&
              s.q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/"),
          );
        } finally {
          s.close();
        }
        const q = new Queue(path), store = new Checkpoints(data);
        try {
          s.handoff.store = store;
          const origin = "https://dashboard.invalid";
          const api = dashboardApi({
            origin,
            queue: q,
            worker: "supervised",
            identify: () => ({ id: "reviewer", grants: ["view", "decision"] }),
          });
          const w = new Worker(q, s.host);
          check(!w.start());
          const proof = q.workspaceReview(7)!;
          const send = (source: string) =>
            api(
              new Request(origin + "/api", {
                method: "POST",
                headers: {
                  origin,
                  "Content-Type": "text/plain",
                  "X-Steward-Revision": String(q.revision(7)),
                  "X-Steward-Command": crypto.randomUUID(),
                },
                body: "/restore #7 " + source + " 監視復旧を確認",
              }),
            );
          check(
            (await send(proof.source)).status === 200 && !s.installs.length,
          );
          const review = s.handoff.review;
          if (revoked) {
            s.handoff.review = async (...args) => ({
              ...await review(...args),
              validUntil: Date.now() - 1,
            });
          }
          const job = w.start()!;
          check(key(job) === "7/2");
          const phase = await runRoleFlow(q, w, job, s.driver);
          if (revoked) {
            check(
              phase === "blocked" && !s.installs.length &&
                !s.calls.some((call) => call.startsWith("7/2/")),
            );
            const pending = q.workspaceReview(7);
            check(
              pending?.kind === "restore" && !q.resume(7, "generic", "skip"),
            );
            check((await send(proof.source)).status === 409);
            s.handoff.review = review;
            check(
              (await send(pending.source)).status === 200 && !s.installs.length,
            );
            check(await runRoleFlow(q, w, w.start()!, s.driver) === "qa");
            check(
              s.installs.map((i) => i.source + "->" + i.generation).join() ===
                "7/1->7/3",
            );
          } else {
            check(
              phase === "qa" && s.installs.map((i) =>
                    i.source + "->" + i.generation
                  ).join() === "7/1->7/2" &&
                s.observed.at(-1) === change.toHex(),
            );
          }
        } finally {
          q.close();
          store.close();
        }
      } finally {
        Deno.removeSync(path);
        Deno.removeSync(data);
      }
    },
  );
}
