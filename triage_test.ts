import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { aging, prioritize } from "./triage.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const now = new Date("2026-01-01T00:02:00Z");
const facts = {
  severity: "moderate",
  impact: "tabs",
  frequency: "often",
  workaround: "restore manually",
  release: "none",
  other: "omit",
};
function setup() {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), db = new DatabaseSync(path);
  q.receive(opened(1));
  q.receive(opened(2), true);
  q.receive(opened(3), false, "hidden", "security");
  q.receive(opened(4), false, "owner", "assigned");
  db.exec(
    "UPDATE history SET ts=CASE WHEN issue=2 THEN '2026-01-01 00:00:30' ELSE '2026-01-01 00:00:00' END",
  );
  const close = () => {
    db.close();
    q.close();
    Deno.removeSync(path);
  };
  return { q, db, close };
}

Deno.test("滞留は指定した経過秒数以上の案件のみ。機密・時刻不明・完了は含めない", () => {
  const { q, close } = setup();
  try {
    eq(aging(q, 120, now).map((a) => a.issue).join(), "1,4");
    eq(aging(q, 90, now).map((a) => a.issue).join(), "1,4,2");
    eq(aging(q, 121, now).length, 0);
    eq(aging(q, 1, new Date("2025-12-01")).length, 0);
    q.observeHumanState(1, "closed", 1);
    eq(aging(q, 120, now).map((a) => a.issue).join(), "4");
    for (const n of [-1, 0, NaN, Infinity]) {
      let rejected = false;
      try {
        aging(q, n, now);
      } catch {
        rejected = true;
      }
      eq(rejected, true);
    }
  } finally {
    close();
  }
});

Deno.test("自動順位は経過を含む判断材料と理由を保存し、手動順位・先行更新・古い判断を保護", () => {
  const { q, close } = setup();
  try {
    const evaluate = () => ({ priority: 1, reason: "frequent" });
    const revision = q.revision(1);
    eq(
      prioritize(q, 1, revision, facts, (input) => {
        eq(input.ageSeconds, 120);
        eq(JSON.stringify(input).includes("omit"), false);
        return evaluate();
      }, now),
      true,
    );
    const record = q.outbox.pending().find((o) =>
      o.target === "jira" && o.event === "priority"
    )!;
    eq(record.payload.includes("restore manually"), true);
    eq(record.payload.includes("frequent"), true);
    eq(record.payload.includes("omit"), false);
    eq(prioritize(q, 1, revision, facts, evaluate, now), false);
    eq(
      prioritize(q, 1, q.revision(1), facts, () => {
        q.note(1, "tabs", "verified", "ref", "role", "note");
        return { priority: 0, reason: "changed" };
      }, now),
      false,
    );
    eq(q.get(1)?.priority, 1);
    q.rank(1, 4, "manual", "human");
    for (const issue of [1, 3, 4]) {
      eq(
        prioritize(q, issue, q.revision(issue), facts, () => {
          throw Error("ineligible");
        }, now),
        false,
      );
    }
    eq(q.get(1)?.manual, 4);
    eq(
      prioritize(
        q,
        2,
        q.revision(2),
        { ...facts, release: " " },
        evaluate,
        now,
      ),
      false,
    );
    eq(
      prioritize(
        q,
        2,
        q.revision(2),
        facts,
        () => ({ priority: 5, reason: "bad" }),
        now,
      ),
      false,
    );
    eq(
      prioritize(
        q,
        2,
        q.revision(2),
        facts,
        () => ({ priority: 2, reason: "" }),
        now,
      ),
      false,
    );
    eq(q.get(2)?.priority, 3);
  } finally {
    close();
  }
});
Deno.test("受付が複数ある案件は滞留にも順位判定にも採用しない", () => {
  const { q, db, close } = setup();
  try {
    for (const ts of ["2026-01-01 00:00:01", "invalid"]) {
      db.exec("DELETE FROM history WHERE issue=1 AND event='backlog'");
      db.prepare(
        "INSERT INTO history(issue,event,ts,detail) VALUES(1,'backlog',?,'')",
      ).run(ts);
      eq(aging(q, 1, now).some((j) => j.issue === 1), false);
      eq(
        prioritize(q, 1, q.revision(1), facts, () => {
          throw Error("ambiguous intake");
        }, now),
        false,
      );
    }
  } finally {
    close();
  }
});
Deno.test("判定中に一時停止と再開を挟んだ古い自動順位を確定しない", () => {
  const { q, close } = setup();
  try {
    eq(
      prioritize(q, 1, q.revision(1), facts, () => {
        eq(q.requestMode("paused"), true);
        eq(q.requestMode("running"), true);
        return { priority: 0, reason: "before pause" };
      }, now),
      false,
    );
    eq(q.get(1)?.priority, 3);
    eq(q.outbox.pending().some((o) => o.event === "priority"), false);
  } finally {
    close();
  }
});
Deno.test("自動順位の判定材料と滞留一覧は全案件の履歴や本文を読み出さない", () => {
  const { q, close } = setup();
  try {
    q.history = () => {
      throw Error("full history requested");
    };
    q.visibleJobs = () => {
      throw Error("full job list requested");
    };
    eq(aging(q, 90, now).map((x) => x.issue).join(), "1,4,2");
    eq(
      prioritize(
        q,
        1,
        q.revision(1),
        facts,
        ({ ageSeconds }) => ({ priority: 2, reason: String(ageSeconds) }),
        now,
      ),
      true,
    );
  } finally {
    close();
  }
});
