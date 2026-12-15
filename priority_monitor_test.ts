import { watchQueue } from "./queue_monitor.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { snapshot } from "./controls.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { monitorServices } from "./service_monitor.ts";
import { config, factors, policy } from "./testing/ranking.ts";
import type { RankingOptions } from "./priority_monitor.ts";
function check(value: unknown): asserts value {
  if (!value) throw Error("Ranking monitor mismatch");
}
async function pass(q: Queue, read = config.read, limit = 3) {
  const stop = new AbortController();
  let state = "";
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    await monitorServices(
      q,
      { ranking: { config: { ...config, read, limit }, intervalMs: 1000 } },
      stop.signal,
      (s) => {
        state = s.state;
        stop.abort();
      },
    );
    return state;
  } finally {
    clearTimeout(timer);
  }
}
Deno.test("順位監視は審査済み要因を再現できる形で保存し、再起動・同一判断・手動順位で重複配信しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const db = new DatabaseSync(path);
  try {
    for (const i of [1, 2, 3]) q.receive(opened(i));
    q.rank(1, 4, "reviewed", "human");
    const seen: number[] = [];
    const read: RankingOptions["read"] = (subject, s) => {
      seen.push(subject.issue);
      return config.read(subject, s);
    };
    check(
      await pass(q, read, 1) === "processed" && q.get(2)?.priority === 1 &&
        q.claimCandidate()?.issue === 2,
    );
    q.close();
    q = new Queue(path);
    check(await pass(q, read, 1) === "processed" && seen.join() === "2,3");
    check(q.get(1)?.manual === 4 && q.get(3)?.priority === 1);
    const op = q.outbox.pending("jira").find((o) =>
      o.issue === 2 && o.event === "priority"
    )!;
    const decision = JSON.parse(
      JSON.parse(JSON.parse(op.payload).detail).reason,
    );
    check(
      decision.policy === policy && decision.score === 8 &&
        decision.points.severity === 2 &&
        decision.factors.release === "minor" && decision.record === 2,
    );
    await pass(q, read);
    await pass(q, read);
    check(
      q.outbox.pending().filter((o) => o.issue === 2 && o.event === "priority")
        .length === 3,
    );
    check(db.prepare("SELECT count(*) n FROM priority_reviews").get()?.n === 2);
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("古い順位資料・別の判定設定・期限切れと判定中の停止・手動変更で自動順位を採用しない", async () => {
  for (
    const field of [
      "issue",
      "revision",
      "intakeRevision",
      "policy",
      "authority",
      "expires",
      "record",
      "modeRevision",
      "pause",
      "human",
      "expired",
      "absent",
      "fields",
    ]
  ) {
    const q = new Queue();
    try {
      q.receive(opened(1));
      await pass(q, async (subject, s) => {
        const input = (await config.read(subject, s))!;
        if (field === "pause") {
          q.requestMode("paused");
          q.requestMode("running");
          return input;
        }
        if (field === "human") {
          q.rank(1, 4, "human", "human");
          return input;
        }
        if (field === "expired") return { ...input, expires: Date.now() - 1 };
        if (field === "absent") return null;
        if (field === "fields") {
          return { ...input, factors: { ...factors, release: "other" } };
        }
        return { ...input, [field]: field === "record" ? -1 : "wrong" };
      });
      check(
        q.get(1)?.priority === 3 &&
          !q.outbox.pending().some((o) =>
            o.event === "priority" && o.payload.includes('"agent"')
          ),
      );
    } finally {
      q.close();
    }
  }
});
Deno.test("応答待ちの順位資料がなくても後続を判定し、手動・保留・非公開の案件は照会しない", async () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    q.receive(opened(3), false, "private", "security");
    q.receive(opened(4), false, "assigned", "assigned");
    const seen: number[] = [];
    check(
      await pass(q, (subject, s) => {
        seen.push(subject.issue);
        return subject.issue === 1
          ? new Promise(() => {})
          : config.read(subject, s);
      }) === "unavailable",
    );
    check(
      q.get(1)?.priority === 3 && q.get(2)?.priority === 1 &&
        seen.join() === "1,2",
    );
  } finally {
    q.close();
  }
});
Deno.test("前の案件を照会中に保留へ移った後続は判定元に渡さない", async () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const seen: number[] = [];
    await pass(q, (subject, s) => {
      seen.push(subject.issue);
      if (subject.issue === 1) {
        q.github.observe({
          issue: 2,
          action: "edited",
          delivery: "edit",
          state: "open",
          updatedAt: "2026-01-01T00:00:00Z",
          assigned: false,
        });
      }
      return config.read(subject, s);
    });
    check(!!q.github.get(2) && seen.join() === "1" && q.get(2)?.priority === 3);
  } finally {
    q.close();
  }
});
Deno.test("判定・順位・履歴・配信予約のどれかが書き込まれなければ全て元に戻す", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), db = new DatabaseSync(path);
  try {
    q.receive(opened(1));
    const at = q.revision(1);
    for (
      const table of [
        "priority_models",
        "priority_reviews",
        "jobs",
        "history",
        "operations",
      ]
    ) {
      db.exec(
        `CREATE TRIGGER skipped BEFORE ${
          table === "jobs" ? "UPDATE" : "INSERT"
        } ON ${table} ${
          table === "operations" ? "WHEN NEW.target='discord'" : ""
        } BEGIN SELECT RAISE(IGNORE); END`,
      );
      try {
        if (q.progress.read("ranking")?.position) await pass(q);
        check(await pass(q) === "unavailable");
        check(
          q.get(1)?.priority === 3 && q.revision(1) === at &&
            !db.prepare("SELECT 1 FROM priority_reviews").get() &&
            !q.outbox.pending().some((o) => o.event === "priority"),
        );
      } finally {
        db.exec("DROP TRIGGER skipped");
      }
    }
    await pass(q);
    check(await pass(q) === "processed" && q.get(1)?.priority === 1);
  } finally {
    q.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("審査した順位の内訳は判断権限に限定し、隔離コピーで元の設定と履歴から再計算", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    check(
      await pass(q, async (subject, s) => {
        const result = (await config.read(subject, s))!;
        return subject.issue === 1 ? result : {
          ...result,
          factors: { ...factors, frequency: "minor", workaround: "minor" },
        };
      }) === "processed",
    );
    check(
      q.get(2)?.priority === 3 &&
        q.outbox.pending().filter((o) =>
            o.issue === 2 && o.event === "priority"
          ).length === 0,
    );
    const see = (decision: boolean) =>
      snapshot(
        q,
        { id: "operator", grants: decision ? ["view", "decision"] : ["view"] },
        undefined,
        {},
      ).jobs.find((j) => j.issue === 1)?.ranking;
    check(
      see(false) === undefined && see(true)?.score === 8 &&
        !JSON.stringify(see(true)).includes("major"),
    );
    const inspect = (sql?: string) => {
      const copy = path + "-review";
      Deno.copyFileSync(path, copy);
      try {
        if (sql) {
          const db = new DatabaseSync(copy);
          try {
            db.exec(sql);
          } finally {
            db.close();
          }
        }
        const hash = snapshotDigest(copy), result = inspectSnapshot(copy, hash);
        check(
          hash === snapshotDigest(copy) &&
            !JSON.stringify(result).includes("major"),
        );
        return result;
      } finally {
        Deno.removeSync(copy);
      }
    };
    const report = inspect();
    check(
      report?.priorityReviews?.checked === 2 &&
        report.priorityReviews.changed === 1 && !report.releaseAllowed,
    );
    for (
      const sql of [
        "UPDATE jobs SET priority=2 WHERE issue=1",
        "UPDATE jobs SET priority=1 WHERE issue=2",
        "DELETE FROM operations WHERE event='priority' AND target='discord'",
        "UPDATE operations SET payload=json_set(payload,'$.job.priority',4) WHERE event='priority' AND target='jira'",
        "UPDATE priority_models SET definition='{}'",
        "UPDATE priority_reviews SET decision=json_set(decision,'$.points.impact',50) WHERE issue=2",
        "UPDATE history SET detail='{}' WHERE event='priority'",
        "DELETE FROM priority_reviews WHERE issue=1",
        "DELETE FROM service_progress WHERE service='ranking'",
        "DROP TABLE priority_models",
      ]
    ) check(inspect(sql) === null);
    check(
      q.rank(1, 4, "operator", "human") && see(true) === undefined &&
        inspect()?.priorityReviews?.checked === 2,
    );
    check(
      q.rank(2, 2, "legacy decision", "agent") &&
        inspect()?.priorityReviews?.checked === 2,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("単独順位巡回は固定した設定で独立審査を照合し、手動順位・障害・古い判断・再起動を区別", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" }),
    file = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  try {
    for (const id of [1, 2, 3]) q.receive(opened(id));
    q.rank(1, 4, "reviewed", "human");
    const args = [
      "ranking",
      path,
      "10",
      "https://ranking.invalid",
      config.authority,
      "1000",
      "3",
      file,
      policy,
    ];
    const rules = JSON.stringify(config.rules);
    let calls = 0;
    const seen = new Set<string>();
    const original = q.priorities.candidates(0, 3);
    let invalid = false;
    const pass = async (mode: string) => {
      const stop = new AbortController(), states: string[] = [];
      const timer = setTimeout(() => stop.abort(), 3000);
      try {
        await watchQueue(
          args,
          stop.signal,
          (state) => {
            states.push(state);
            stop.abort();
          },
          () => Promise.reject(Error("unexpected")),
          (req) => {
            calls++;
            const nonce = req.headers.get("X-Steward-Nonce");
            const issue = Number(req.url.split("/").at(-1));
            if (
              !nonce || seen.has(nonce) || req.method !== "GET" || req.body ||
              req.url !== "https://ranking.invalid/v1/priorities/" + issue ||
              issue === 1
            ) invalid = true;
            if (nonce) seen.add(nonce);
            const subject = original.find((row) => row.issue === issue)!;
            const response = (assessment: unknown) =>
              Promise.resolve(
                Response.json({
                  authority: config.authority,
                  repo: "Floorp-Projects/Floorp",
                  issue,
                  nonce,
                  assessment,
                }),
              );
            if (issue === 2 && mode === "failure") {
              return Promise.reject(Error("offline"));
            }
            if (issue === 3 && mode !== "failure") return response(null);
            const a = {
              revision: subject.revision,
              intakeRevision: subject.intakeRevision,
              modeRevision: subject.modeRevision,
              policy,
              record: 1,
              expires: Date.now() + 60000,
              factors,
            };
            if (mode === "extra") {
              return response({
                ...a,
                factors: { ...factors, ageSeconds: 300 },
              });
            }
            if (mode === "expired") {
              return response({ ...a, expires: Date.now() - 1 });
            }
            if (mode === "policy") return response({ ...a, policy: "old" });
            if (mode === "revision") {
              return response({ ...a, revision: subject.revision + 1 });
            }
            return response(a);
          },
        );
      } finally {
        clearTimeout(timer);
      }
      return states.join();
    };
    for (
      const bad of [
        rules.replace('"points":', '"points":{},"points":'),
        JSON.stringify({ ...config.rules, other: true }),
        JSON.stringify({ ...config.rules, minimum: [9, 8, 6, 4] }),
      ]
    ) {
      Deno.writeTextFileSync(file, bad);
      let refused = false;
      try {
        await pass("invalid");
      } catch {
        refused = true;
      }
      check(refused && calls === 0);
    }
    Deno.writeTextFileSync(file, rules);
    check(
      await pass("failure") === "unavailable" && q.get(3)?.priority === 1 &&
        q.get(2)?.priority !== 1,
    );
    for (
      const mode of ["extra", "expired", "revision", "policy", "ok", "repeat"]
    ) {
      check(await pass("wrap") === "idle");
      const state = await pass(mode);
      check(
        state ===
          (mode === "extra"
            ? "unavailable"
            : mode === "ok"
            ? "processed"
            : "waiting"),
      );
    }
    check(
      q.get(1)?.manual === 4 && q.get(2)?.priority === 1 && !invalid &&
        seen.size === 14,
    );
    check(
      q.outbox.pending("jira").filter((op) =>
        op.event === "priority" && op.issue === 2
      ).length === 1,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
    Deno.removeSync(file);
  }
});

Deno.test("順位の記録中に審査期限を過ぎたら変更・予約・既読記録をまとめて戻し、再起動後に再照合", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const now = Date.now;
  try {
    q.receive(opened(1));
    const revision = q.revision.bind(q), original = revision(1);
    let expired = false;
    // Move the clock only after the change, when the result revision is read.
    q.revision = (issue) => {
      if (q.get(issue)?.priority === 1) {
        expired = true;
        Date.now = () => now() + 120000;
      }
      return revision(issue);
    };
    try {
      const result = await pass(q);
      check(expired && result === "unavailable");
    } finally {
      Date.now = now;
    }
    q.close();
    q = new Queue(path);
    check(
      q.get(1)?.priority === 3 && q.revision(1) === original &&
        !q.outbox.pending().some((o) => o.event === "priority"),
    );
    if (q.progress.read("ranking")?.position) await pass(q);
    check(await pass(q) === "processed" && q.get(1)?.priority === 1);
    check(
      q.outbox.pending("jira").filter((o) => o.event === "priority").length ===
        1,
    );
  } finally {
    Date.now = now;
    q.close();
    Deno.removeSync(path);
  }
});
