import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { monitorServices } from "./service_monitor.ts";
import { priorityModel } from "./priority_model.ts";
import type { RankingOptions } from "./priority_monitor.ts";
function check(value: unknown): asserts value {
  if (!value) throw Error("Ranking monitor mismatch");
}
const levels = { minor: 0, major: 2 };
const rules = {
  points: {
    severity: levels,
    impact: levels,
    frequency: levels,
    workaround: levels,
    release: levels,
  },
  aging: [{ seconds: 1000, points: 1 }],
  minimum: [10, 8, 6, 4] as [number, number, number, number],
};
const policy = priorityModel(rules).digest;
const factors = {
  severity: "major",
  impact: "major",
  frequency: "major",
  workaround: "major",
  release: "minor",
};
const config: RankingOptions = {
  authority: "review",
  rules,
  limit: 3,
  timeoutMs: 500,
  read: (subject) =>
    Promise.resolve({
      ...subject,
      record: subject.issue,
      authority: "review",
      policy,
      factors,
      expires: Date.now() + 60000,
    }),
};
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
