import { reviewFormalPage } from "./formal_monitor.ts";
import { DatabaseSync } from "node:sqlite";
import { dashboardApi } from "./dashboard.ts";
import {
  baseline,
  driverFixture,
  evidence,
  fake,
  modelOutput,
  proposal,
  report,
  type Request,
} from "./testing/role_fixture.ts";
import { opened, sample } from "./demo.ts";
import { knowledgeFor } from "./knowledge.ts";
import { Queue, REPO } from "./queue.ts";
import { type RoleEvidence, runRoleFlow } from "./role_flow.ts";
import { type Question, sequence } from "./role_ledger.ts";
import { monitorRoles } from "./role_monitor.ts";
import { Supervisor } from "./supervisor.ts";
import { key, MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const question: Question = {
  kind: "compatibility",
  options: [
    { proposal: "keep legacy", impact: "more maintenance" },
    { proposal: "require migration", impact: "upgrade required" },
  ],
};
const admin = { id: "operator", grants: ["decision"] as const };

function setup(q = new Queue(), host = new MockGVisor()) {
  q.receive(opened(7));
  const worker = new Worker(q, host);
  const job = worker.start()!;
  return { q, worker, host, job, ...driverFixture() };
}

for (const phase of ["ACP", "証拠"]) {
  Deno.test(
    phase + "・停止応答の両方がなくても緊急停止で世代全体の待機を終了",
    async () => {
      const { q, worker, host, driver, job } = setup();
      const ready = Promise.withResolvers<void>();
      let stopped = 0;
      try {
        host.confirm = false;
        driver.timeoutMs = 1000;
        if (phase === "ACP") {
          driver.open = () => ({
            input: new WritableStream({
              write() {
                ready.resolve();
              },
            }),
            output: new ReadableStream(),
            stop() {
              stopped++;
              return new Promise(() => {});
            },
          });
        } else {
          driver.inspect = (_, signal) => {
            signal.addEventListener("abort", () => stopped++, { once: true });
            ready.resolve();
            return new Promise(() => {});
          };
        }
        const result = runRoleFlow(q, worker, job, driver);
        await ready.promise;
        q.requestMode("emergency");
        eq(worker.interrupt(key(job)), false);
        eq(stopped, 1);
        eq(await result, "stopping");
        eq(q.occupied(), true);
        host.confirm = true;
        eq(worker.recover(key(job)), true);
        eq(q.get(7)?.hold, "interrupted");
        eq(q.roles.observations(job).length, 0);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("証拠の取得期限を越えたら中断。遅着した原本を採用せず、同じ試行を再実行しない", async () => {
  const { q, worker, job, driver, openedRoles } = setup();
  const late = Promise.withResolvers<RoleEvidence>();
  let request!: Request;
  try {
    driver.timeoutMs = 30;
    driver.inspect = (r) => {
      request = r;
      return late.promise;
    };
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    eq(q.get(7)?.hold, "interrupted");
    eq(q.get(7)?.reason, "role flow timed out");
    late.resolve(evidence(request));
    eq(await runRoleFlow(q, worker, job, driver), "inactive");
    eq(openedRoles.length, 1);
    eq(q.roles.observations(job).length, 0);
  } finally {
    q.close();
  }
});

for (const phase of ["opening", "review"]) {
  Deno.test(
    "待機中の枠切れで依頼送信と正式 QA への移行を止める " + phase,
    async () => {
      const { q, worker, job, driver, prompts } = setup();
      let available = true;
      try {
        driver.quotaAvailable = () => available;
        const open = driver.open;
        driver.open = (r) => {
          if (phase === "opening") available = false;
          return open(r);
        };
        driver.inspect = (r) => {
          if (r.role === "review") available = false;
          return Promise.resolve(evidence(r));
        };
        eq(await runRoleFlow(q, worker, job, driver), "blocked");
        eq(q.get(7)?.hold, "quota");
        eq(q.get(7)?.checkpoint, "saved");
        eq(prompts.length, phase === "opening" ? 0 : 5);
        if (phase === "opening") eq(q.sessions().length, 0);
        eq(q.caseRecord(job, "proposal"), undefined);
        eq(q.outbox.pending().some((o) => o.target === "github"), false);
      } finally {
        q.close();
      }
    },
  );
}

const ask = (r: Request): Promise<RoleEvidence> =>
  Promise.resolve({
    ...r,
    outcome: "question",
    receipt: r.run + "/question",
    question,
  });

Deno.test("判断を別案件に流用しない。仕様の変更前の選択は再確認まで次の試行に渡さない", async () => {
  const { q, worker, job, driver, openedRoles } = setup();
  const inspect = driver.inspect;
  try {
    driver.inspect = ask;
    q.receive(opened(8));
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    const first = q.roles.latestQuestion(7)!;
    const other = worker.start()!;
    driver.open = (r) => fake("case/" + r.issue + "/" + r.role, [], []);
    eq(await runRoleFlow(q, worker, other, driver), "blocked");
    eq(q.roles.decide(admin, job, 8, 0, "approved", first.source), true);
    eq(q.roles.decide(admin, other, 8, 1, "wrong issue"), false);
    eq(q.roles.decide(admin, other, 9, 1, "wrong source", first.source), false);
    eq(q.roles.latestQuestion(8)?.decision, null);
    eq(q.note(7, "tabs", "approved", "spec-2", "owner", "new"), true);
    const expired = q.roles.latestQuestion(7)!;
    eq(expired.decision, null);
    eq(expired.needsReconfirmation, true);
    const retry = worker.start()!;
    driver.inspect = inspect;
    eq(await runRoleFlow(q, worker, retry, driver), "blocked");
    eq(openedRoles.length, 1);
    eq(q.roles.decide(admin, retry, 10, 1, "old context", first.source), false);
    eq(q.roles.decide(admin, retry, 10, 1, "missing context"), false);
    eq(
      q.roles.decide(admin, retry, 10, 1, "current context", expired.source),
      true,
    );
    eq(await runRoleFlow(q, worker, worker.start()!, driver), "qa");
    eq(q.roles.latestQuestion(7)?.decision?.id, 10);
  } finally {
    q.close();
  }
});

Deno.test("判断を適用した後でも最終レビュー中の仕様改訂で旧判断を失効し、QA を予約しない", async () => {
  const { q, worker, job, driver } = setup();
  try {
    driver.inspect = ask;
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    eq(q.roles.decide(admin, job, 7, 1, "decision"), true);
    const next = worker.start()!;
    driver.inspect = (r) => {
      if (r.role === "review") {
        eq(q.note(7, "tabs", "obsolete", "spec-2", "owner", "updated"), true);
      }
      return Promise.resolve(evidence(r));
    };
    eq(await runRoleFlow(q, worker, next, driver), "blocked");
    eq(q.roles.latestQuestion(7)?.needsReconfirmation, true);
    eq(q.get(7)?.hold, "spec");
    eq(q.roles.observations(next).length, 4);
    eq(q.caseRecord(next, "proposal"), undefined);
    eq(q.outbox.pending().some((op) => op.target === "github"), false);
  } finally {
    q.close();
  }
});

for (const phase of ["stopping", "qa", "review", "lost"]) {
  Deno.test(
    "仕様判断が実装後に失効したら未送信の PR 予約を撤回し旧合格を使わず再確認する " +
      phase,
    async () => {
      const { q, worker, job, driver, host } = setup();
      try {
        const inspect = driver.inspect;
        driver.inspect = ask;
        eq(await runRoleFlow(q, worker, job, driver), "blocked");
        const source = q.roles.latestQuestion(7)!.source;
        eq(q.roles.decide(admin, job, 9, 0, "choice", source), true);
        const next = worker.start()!;
        driver.inspect = inspect;
        host.confirm = phase !== "stopping";
        eq(
          await runRoleFlow(q, worker, next, driver),
          phase === "stopping" ? "stopping" : "qa",
        );
        if (phase !== "stopping") {
          eq(q.expect(7, sample.sha, sample.run), true);
          if (phase === "review") eq(q.result(7, sample), "review");
          eq(q.outbox.pending("github").some((op) => op.event === "qa"), true);
        }
        let writes = 0, confirmed = false;
        const dispatch = () =>
          q.outbox.drainRoutes(
            () => ({
              apply() {
                writes++;
                throw Error("Acknowledgement lost");
              },
              lookup() {
                return confirmed
                  ? { kind: "confirmed", receipt: "synthetic-receipt" }
                  : { kind: "unknown" };
              },
            }),
            false,
            "github",
          );
        if (phase === "lost") await dispatch();
        eq(
          q.note(7, "tabs", "obsolete", "changed", "editor", "obsolete"),
          true,
        );
        if (phase === "stopping") {
          host.confirm = true;
          eq(worker.recover(), true);
        }
        eq(q.get(7)?.hold, "spec");
        eq(q.get(7)?.expected, null);
        eq(q.result(7, sample), "ignored");
        eq(q.finish(7, sample.sha), false);
        if (phase === "lost") {
          await dispatch();
          eq(q.outbox.pending("github")[0].uncertain, true);
          confirmed = true;
          await dispatch();
          eq(writes, 1);
          eq(q.get(7)?.hold, "spec");
        }
        eq(q.outbox.pending("github").some((op) => op.event === "qa"), false);
        eq(
          q.outbox.pending("discord").some((op) => op.event === "result"),
          false,
        );
        eq(q.roles.decide(admin, next, 10, 1, "stale", source), false);
        const updated = q.roles.pendingChoice(7)!;
        eq(updated.needsReconfirmation, true);
        eq(q.roles.decide(admin, next, 10, 1, "changed", updated.source), true);
        eq(q.get(7)?.stage, "queued");
        eq(q.outbox.pending("github").length, 0);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("接続開始と中断が重なり接続元が例外を返しても中断対象を一度だけ解放", async () => {
  const { q, worker, driver, job } = setup();
  try {
    driver.open = () => {
      q.requestMode("emergency");
      worker.interrupt(key(job));
      throw Error("transport lost");
    };
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    eq(q.get(7)?.hold, "interrupted");
    eq(q.history().filter((h) => h.event === "blocked").length, 1);
    eq(q.occupied(), false);
  } finally {
    q.close();
  }
});

Deno.test("確認済み着手から同じ監視担当の5役と正式 QA までを一度だけ進める", async () => {
  const q = new Queue(), supervisor = new Supervisor(q, new MockGVisor());
  const stop = new AbortController(), { driver, openedRoles } = driverFixture();
  const updatedAt = "2026-11-01T00:00:00Z";
  let prepared = 0, requests = 0;
  try {
    q.github.observe({
      issue: 7,
      action: "opened",
      delivery: "opened",
      state: "open",
      updatedAt,
      assigned: false,
    });
    q.github.confirm(7, 1, "normal", {
      issue: 7,
      state: "open",
      assigned: false,
      updatedAt,
      author: "User",
    });
    await monitorRoles(supervisor, {
      contract: {
        contract: "fixture",
        unit: "included",
        maxAgeMs: 5000,
        read: (nonce) =>
          Promise.resolve({
            contract: "fixture",
            unit: "included",
            nonce,
            active: true,
            paidFallback: false,
            remaining: 1,
            asOf: Date.now(),
            expires: Date.now() + 5000,
          }),
      },
      preparationMs: 1000,
      intervalMs: 5,
      observationMs: 1000,
      signal: stop.signal,
      observe: () => Promise.resolve({ quotaAvailable: true }),
      quotaAvailable: () => true,
      request: () => {
        requests++;
        return Promise.resolve(
          Response.json({
            repository_url: "https://api.github.com/repos/" + REPO,
            number: 7,
            updated_at: updatedAt,
            state: "open",
            assignees: [],
          }),
        );
      },
      prepare(job) {
        eq(key(job), "7/1");
        prepared++;
        return Promise.resolve(driver);
      },
      record: () => {},
    }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (q.get(7)?.stage !== "working" || prepared > 1) stop.abort();
    });
    eq(q.get(7)?.stage, "qa");
    eq(openedRoles.join(), sequence.join());
    eq(prepared, 1);
    eq(requests, 1);
  } finally {
    q.close();
  }
});

Deno.test("5役を順に分け、独立した検証・レビューで同一 SHA を照合。正式 QA には合格させない", async () => {
  const { q, worker, host, job, driver, openedRoles, prompts, requests } =
    setup();
  try {
    host.confirm = false;
    eq(await runRoleFlow(q, worker, job, driver), "stopping");
    eq(openedRoles.join(), sequence.join());
    eq(new Set(q.sessions().map((s) => s.session)).size, 5);
    eq(prompts[0].includes("criteria"), false);
    eq(prompts[2].includes("no duplicates"), true);
    eq(prompts[2].includes("synthetic diff"), false);
    eq(prompts[3].includes("synthetic diff"), true);
    eq(prompts[4].includes("regression result"), true);
    eq(prompts.join().includes(modelOutput), false);
    eq(JSON.stringify(requests).includes(report), false);
    eq(JSON.stringify(requests).includes(modelOutput), false);
    eq(requests[3].head, sample.sha);
    eq(requests[4].head, sample.sha);
    const records = q.roles.observations(job);
    eq(records.map((r) => r.role).join(), sequence.join());
    eq(records[1].specification, "spec/7");
    eq(records[1].implementation, "file/7");
    eq(records.slice(2).map((r) => r.actor).join(), "3,4,5");
    eq(records.slice(2).every((r) => r.sha === sample.sha), true);
    eq(JSON.stringify(records).includes(modelOutput), false);
    eq(q.caseRecord(job, "proposal")?.sha, sample.sha);
    eq(q.get(7)?.stage, "working");
    eq(q.outbox.pending().some((r) => r.target === "github"), false);
    host.confirm = true;
    eq(new Worker(q, host).recover(key(job)), true);
    eq(q.get(7)?.stage, "qa");
    eq(q.get(7)?.expected, null);
    eq(q.get(7)?.sha, sample.sha);
    eq(JSON.stringify(q.outbox.pending()).includes(modelOutput), false);
    eq(JSON.stringify(q.outbox.pending()).includes(report), false);
    eq(await runRoleFlow(q, worker, job, driver), "inactive");
  } finally {
    q.close();
  }
});

Deno.test("実装担当の自己判定や同じ ACP セッションを拒む", async () => {
  for (const [verify, review] of [[3, 5], [4, 3], [4, 4], [4, 5]]) {
    const { q, job, worker, driver, prompts } = setup();
    try {
      driver.actors = { ...driver.actors, verify, review };
      driver.open = () => fake("same-session", prompts, []);
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      eq(prompts.length, verify === 3 || review === 3 ? 0 : 1);
      eq(q.caseRecord(job, "baseline"), undefined);
    } finally {
      q.close();
    }
  }
});

Deno.test("検証とレビューの同一担当には役ごとの独立したセッションと証拠を要求", async () => {
  for (const reused of [true, false]) {
    const { q, job, worker, driver } = setup();
    try {
      driver.actors = { ...driver.actors, review: driver.actors.verify };
      driver.inspect = (r) =>
        Promise.resolve(
          reused && r.role === "review"
            ? { ...evidence(r), receipt: r.run + "/verify" }
            : evidence(r),
        );
      eq(await runRoleFlow(q, worker, job, driver), reused ? "blocked" : "qa");
      const records = q.roles.observations(job);
      eq(records.length, reused ? 4 : 5);
      if (!reused) {
        eq(records[3].actor, records[4].actor);
        eq(records[3].session === records[4].session, false);
        eq(records[3].receipt === records[4].receipt, false);
      }
    } finally {
      q.close();
    }
  }
});

for (
  const [label, phase, replace] of [
    ["確認元なし", "triage", () => null],
    ["既存仕様なし", "investigate", () => ({ specification: " " })],
    ["実装の出典なし", "investigate", () => ({ implementation: "" })],
    [
      "再現未確認",
      "investigate",
      () => ({ baseline: { ...baseline, reproduced: false } }),
    ],
    [
      "受入条件なし",
      "investigate",
      () => ({ baseline: { ...baseline, criteria: [] } }),
    ],
    ["別案件", "implement", () => ({ issue: 8 })],
    ["別試行", "implement", () => ({ attempt: 2 })],
    ["別実行", "implement", () => ({ run: "other" })],
    ["別セッション", "verify", () => ({ session: "session/implement" })],
    ["実装側の判定", "verify", () => ({ actor: 3 })],
    ["別の役", "verify", () => ({ role: "review" })],
    ["別コミット", "verify", () => ({ head: "b".repeat(40) })],
    ["受入条件の一部だけ", "verify", () => ({ passed: ["saved"] })],
    ["回帰不合格", "verify", () => ({ regressionPassed: false })],
    ["検証担当の承認", "review", () => ({ actor: 4 })],
    ["重大指摘あり", "review", () => ({ unresolvedMajor: 1 })],
    [
      "別の変更を提出",
      "review",
      () => ({ proposal: { ...proposal, sha: "b".repeat(40) } }),
    ],
    [
      "確認記録を流用",
      "review",
      (r: Request) => ({ receipt: r.run + "/triage" }),
    ],
  ] as const
) {
  Deno.test("AI の自己承認では進めない / " + label, async () => {
    const { q, worker, job, driver, openedRoles } = setup();
    try {
      driver.inspect = (r) => {
        const patch = r.role === phase ? replace(r) : {};
        return Promise.resolve(
          patch && { ...evidence(r), ...patch } as RoleEvidence,
        );
      };
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      eq(openedRoles.at(-1), phase);
      eq(q.caseRecord(job, "proposal"), undefined);
      eq(q.outbox.pending().some((r) => r.target === "github"), false);
    } finally {
      q.close();
    }
  });
}

Deno.test("仕様判断を保存して停止。復旧後も権限・選択肢・再送と世代を照合して同じ役だけ再接続", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const fixture = setup(new Queue(path));
  let { q, worker } = fixture;
  const { host, job, driver, requests, prompts, loaded } = fixture;
  const inspect = driver.inspect;
  try {
    driver.inspect = (r, s) =>
      r.role === "investigate"
        ? Promise.resolve({
          ...r,
          receipt: "question/1",
          outcome: "question",
          question,
        })
        : inspect(r, s);
    host.confirm = false;
    eq(await runRoleFlow(q, worker, job, driver), "stopping");
    eq(q.roles.decide(admin, job, 9, 0, "too early"), false);
    eq(q.caseRecord(job, "baseline"), undefined);
    eq(q.stopPlan(job)?.next.stage, "blocked");
    q.close();
    host.confirm = true;
    q = new Queue(path);
    worker = new Worker(q, host);
    eq(worker.recover(), true);
    eq(q.get(7)?.hold, "spec");
    eq(
      q.roles.latestQuestion(7)?.question.options[1].impact,
      "upgrade required",
    );
    eq(q.resume(7, "unrelated", "requeue"), false);
    eq(
      q.roles.decide({ id: "other", grants: [] }, job, 9, 0, "unauthorized"),
      false,
    );
    eq(q.audits().at(-1)?.allowed, 0);
    eq(q.roles.decide(admin, { ...job, attempt: 0 }, 9, 0, "previous"), false);
    eq(q.roles.decide(admin, job, 9, 2, "unknown"), false);
    eq(q.roles.decide(admin, job, 9, 1, " "), false);
    eq(q.roles.decide(admin, job, 9, 0, "retain compatibility"), true);
    eq(q.roles.decide(admin, job, 9, 1, "duplicate"), false);
    const next = worker.start()!;
    eq(next.attempt, 2);
    driver.inspect = inspect;
    eq(await runRoleFlow(q, worker, next, driver), "qa");
    eq(q.roles.latestQuestion(7)?.decision?.actor, "operator");
    eq(q.roles.latestQuestion(7)?.decision?.reason, "retain compatibility");
    eq(loaded.join(), "session/triage,session/investigate");
    eq(requests.at(-1)?.decisionId, 9);
    eq(prompts[4].includes("keep legacy"), true);
    eq(prompts[4].includes("require migration"), false);
    eq(prompts[4].includes("retain compatibility"), false);
    eq(
      JSON.stringify(q.outbox.pending()).includes("retain compatibility"),
      false,
    );
    eq(q.roles.observations(job).length, 2);
    eq(q.roles.observations(next).length, 5);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

for (const kind of ["specification", "retirement", "downstream"] as const) {
  Deno.test("未決の判断は再投入だけで解除されない / " + kind, async () => {
    const { q, worker, job, driver, openedRoles } = setup();
    try {
      driver.inspect = (r) =>
        Promise.resolve({
          ...r,
          receipt: "stopped",
          outcome: "question",
          question: { ...question, kind },
        });
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      const blocked = q.get(7)!;
      eq(blocked.hold, "spec");
      eq(q.roles.latestQuestion(7)?.question.kind, kind);
      eq(q.resume(7, "generic", "requeue", "blocked", blocked), true);
      const next = worker.start()!;
      eq(await runRoleFlow(q, worker, next, driver), "blocked");
      eq(openedRoles.length, 1);
      eq(q.roles.decide(admin, job, 12, 0, "late"), false);
      eq(q.roles.decide(admin, next, 12, 1, "current"), true);
    } finally {
      q.close();
    }
  });
}

Deno.test("承認済み仕様との矛盾は知識の参照を残し、実装に進まない", async () => {
  const { q, worker, job, driver, openedRoles } = setup();
  try {
    q.note(7, "tabs", "approved", "spec/7", "editor", "legacy");
    q.note(7, "tabs", "conflict", "case/7", "investigator", "inconsistent");
    const records = knowledgeFor(q, "tabs");
    const pair = {
      feature: "tabs",
      approved: records.approved[0].id,
      conflict: records.conflict[0].id,
    };
    driver.inspect = (r) =>
      Promise.resolve(
        r.role === "investigate"
          ? { ...r, receipt: "conflict", outcome: "conflict", pair }
          : evidence(r),
      );
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    eq(q.get(7)?.hold, "spec");
    eq(
      q.get(7)?.reason,
      "knowledge/" + pair.approved + "/conflict/" + pair.conflict,
    );
    eq(openedRoles.length, 2);
    eq(q.roles.decide(admin, job, 33, 0, "wrong channel"), false);
  } finally {
    q.close();
  }
});

Deno.test("照合中の二重実行を防ぎ、世代交代後の遅着結果で次の作業を変更しない", async () => {
  const { q, worker, job, driver, openedRoles } = setup();
  const pending = Promise.withResolvers<RoleEvidence>();
  const ready = Promise.withResolvers<Request>();
  try {
    driver.inspect = (r) => {
      if (r.role !== "review") return Promise.resolve(evidence(r));
      ready.resolve(r);
      return pending.promise;
    };
    const old = runRoleFlow(q, worker, job, driver);
    const request = await ready.promise;
    eq(await runRoleFlow(q, worker, job, driver), "busy");
    eq(openedRoles.length, 5);
    q.requestMode("emergency");
    eq(worker.interrupt(key(job)), true);
    eq(q.requestMode("running"), true);
    eq(q.resume(7, "review-1", "operator restart"), true);
    const next = worker.start()!;
    pending.resolve(evidence(request));
    eq(await old, "inactive");
    eq(worker.owns(key(next)), true);
    eq(q.stopPlan(next), null);
    eq(q.caseRecord(job, "proposal"), undefined);
    eq(q.roles.observations(job).length, 4);
    eq(q.roles.observations(next).length, 0);
  } finally {
    q.close();
  }
});

Deno.test("証拠の確認が応答しなくても中断でき、削除確認が届くまで枠を保持", async () => {
  const { q, worker, host, job, driver, abort } = setup();
  const waiting = Promise.withResolvers<void>();
  try {
    host.confirm = false;
    driver.inspect = () => {
      waiting.resolve();
      return new Promise(() => {});
    };
    const pending = runRoleFlow(q, worker, job, driver);
    await waiting.promise;
    abort.abort();
    eq(await pending, "stopping");
    eq(q.get(7)?.stage, "working");
    eq(worker.start(), null);
    host.confirm = true;
    eq(worker.recover(key(job)), true);
    eq(q.get(7)?.hold, "interrupted");
  } finally {
    q.close();
  }
});

Deno.test("再開時に担当を入れ替えても、同じ変更の旧実装者は検証もレビューもできない", async () => {
  for (const role of ["verify", "review"] as const) {
    const { q, worker, job, driver, openedRoles } = setup();
    try {
      driver.quotaAvailable = (r) => r.role !== "verify";
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      eq(q.roles.authored(3, sample.sha), true);
      eq(q.roles.authored(3, "c".repeat(40)), false);
      eq(q.resume(7, "restored", "quota restored"), true);
      const next = worker.start()!;
      driver.actors = { ...driver.actors, implement: 6, [role]: 3 };
      driver.quotaAvailable = () => true;
      eq(await runRoleFlow(q, worker, next, driver), "blocked");
      eq(openedRoles.includes(role), false);
      eq(q.caseRecord(next, "proposal"), undefined);
    } finally {
      q.close();
    }
  }
});

Deno.test("確認中に前の役のセッションが変わると結果を受理しない", async () => {
  const { q, worker, job, driver, openedRoles } = setup();
  try {
    driver.inspect = (r) => {
      if (r.role === "verify") {
        q.saveSession(job, "implement", "replacement", "saved");
      }
      return Promise.resolve(evidence(r));
    };
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    eq(openedRoles.length, 4);
    eq(q.roles.observations(job).length, 3);
  } finally {
    q.close();
  }
});

Deno.test("途中の利用枠切れ・確認元の例外時は次の役を開かず、内部例外を転記しない", async () => {
  for (const quota of [true, false]) {
    const { q, worker, job, driver, openedRoles } = setup();
    try {
      driver.quotaAvailable = (r) => r.role !== "implement" || quota;
      driver.inspect = (r) => {
        if (quota && r.role === "investigate") throw Error("private-error");
        return Promise.resolve(evidence(r));
      };
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      eq(openedRoles.length, 2);
      eq(q.get(7)?.hold, quota ? null : "quota");
      eq(JSON.stringify(q.outbox.pending()).includes("private-error"), false);
    } finally {
      q.close();
    }
  }
});

Deno.test("管理画面の判断は閲覧と決定権限・提示版・最新の原典に固定し、重複送信も一度だけ反映", async () => {
  const { q, worker, job, driver } = setup();
  const origin = "https://dashboard.invalid";
  let granted = false;
  const handle = dashboardApi({
    origin,
    queue: q,
    worker,
    identify: () => ({
      id: "operator",
      grants: granted ? ["view", "decision"] : ["view"],
    }),
  });
  const read = async () =>
    (await (await handle(new Request(origin + "/api"))).json()).jobs[0];
  const post = (
    source: string,
    revision: number,
    id = crypto.randomUUID(),
    choice = 1,
  ) =>
    handle(
      new Request(origin + "/api", {
        method: "POST",
        headers: {
          origin,
          "content-type": "text/plain",
          "x-steward-command": id,
          "x-steward-revision": String(revision),
        },
        body: "/choose #7 " + source + " " + choice + " 互換性を維持する",
      }),
    );
  try {
    driver.inspect = ask;
    eq(await runRoleFlow(q, worker, job, driver), "blocked");
    const first = q.roles.latestQuestion(7)!;
    eq((await read()).question, undefined);
    eq((await post(first.source, q.revision(7))).status, 403);
    granted = true;
    const row = await read();
    eq(row.question.options[1].impact, question.options[1].impact);
    eq(row.question.source, first.source);
    eq(q.rank(7, 2, "operator", "human"), true);
    eq((await post(first.source, row.revision)).status, 409);
    eq(q.note(7, "tabs", "approved", "spec-2", "owner", "new"), true);
    eq((await post(first.source, q.revision(7))).status, 409);
    const current = await read();
    eq(current.question.needsReconfirmation, true);
    const submit = (id = crypto.randomUUID(), choice = 1) =>
      post(current.question.source, current.revision, id, choice);
    eq((await submit(undefined, 9)).status, 409);
    const id = crypto.randomUUID();
    eq((await submit(id)).status, 200);
    eq((await submit(id)).status, 200);
    eq((await submit(id, 0)).status, 409);
    eq((await read()).question, undefined);
    eq(q.get(7)?.stage, "queued");
    eq(q.roles.latestQuestion(7)?.decision?.reason, "互換性を維持する");
    eq(
      q.audits().filter((a) => a.action === "decision" && a.allowed).length,
      1,
    );
    eq(
      JSON.stringify([q.outbox.pending(), q.audits(), q.history()]).includes(
        "互換性を維持する",
      ),
      false,
    );
  } finally {
    q.close();
  }
});
for (
  const fault of [
    "none",
    "revoked",
    "actor",
    "summary",
    "status",
    "source",
    "hidden",
    "late",
    "receipt",
    "superseded",
    "origin",
    "reported",
    "expired",
  ]
) {
  Deno.test(
    "別案件の承認済み知識は個別許可した要約だけを調査担当へ渡し、失効時に進めない " +
      fault,
    async () => {
      const { q, job, worker, driver, openedRoles, prompts } = setup();
      try {
        q.receive(opened(9));
        q.note(
          9,
          "tabs",
          "approved",
          "private-source",
          "private-editor",
          "authorized-summary",
        );
        const grant = {
          authority: "fixture",
          record: 42,
          note: knowledgeFor(q, "tabs").approved[0].id,
          originIssue: fault === "origin" ? 8 : 9,
          feature: "tabs",
          source: "private-source",
          summary: "authorized-summary",
          actor: 2,
          issue: 7,
          attempt: 1,
          expires: Date.now() + 60000,
        };
        if (fault === "actor") grant.actor++;
        if (fault === "summary") grant.summary = "substitute";
        if (fault === "source") grant.source = "another";
        if (fault === "expired") grant.expires = 1;
        if (fault === "status") {
          q.note(9, "tabs", "obsolete", "revision", "editor", "outdated");
        }
        if (fault === "hidden") {
          q.github.observe({
            issue: 9,
            action: "edited",
            state: "open",
            assigned: false,
            delivery: "edit",
            updatedAt: "2026-12-01T00:00:00Z",
          });
        }
        if (fault === "superseded") {
          q.note(7, "tabs", "approved", "revision", "editor", "new");
        }
        let allowed = true;
        driver.reuse = {
          authority: "fixture",
          read: () => allowed ? grant : null,
        };
        driver.inspect = (r) => {
          const proof = evidence(r);
          if (r.role === "investigate") {
            if (fault === "revoked") {
              allowed = false;
            }
            if (fault === "reported") {
              q.note(7, "tabs", "conflict", "revision", "editor", "changed");
              return Promise.resolve({
                ...r,
                receipt: "conflict-report",
                outcome: "conflict" as const,
                pair: {
                  feature: "tabs",
                  approved: grant.note,
                  conflict: knowledgeFor(q, "tabs").conflict[0].id,
                },
              });
            }
            if (fault === "late") {
              q.note(7, "tabs", "conflict", "revision", "editor", "changed");
            }
            if (fault === "receipt") {
              delete proof.reuseDigest;
            }
          }
          return Promise.resolve(proof);
        };
        const result = await runRoleFlow(q, worker, job, driver);
        const valid = fault === "none",
          shared = valid ||
            ["revoked", "late", "receipt", "reported"].includes(fault);
        eq(result, valid ? "qa" : "blocked");
        eq(openedRoles.includes("implement"), valid);
        if (fault === "reported") eq(q.get(7)?.hold, "spec");
        if (shared) eq(q.singleUseSession("session/investigate"), true);
        eq(
          prompts.filter((p) => p.includes("authorized-summary")).length,
          shared ? 1 : 0,
        );
        if (shared) {
          eq(prompts[1].includes("authorized-summary"), true);
        }
        eq(prompts.join().includes("private-editor"), false);
        eq(prompts.join().includes("private-source"), false);
        const observations = q.roles.observations(job);
        eq(
          observations.find((p) => p.role === "investigate")?.reuse?.record,
          valid || fault === "reported" ? 42 : undefined,
        );
        eq(JSON.stringify(observations).includes("authorized-summary"), false);
      } finally {
        q.close();
      }
    },
  );
}
for (const role of ["investigate", "implement"]) {
  Deno.test(
    "別案件の承認済み知識による判断は再起動後も元の機能の変更で再確認する " +
      role,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { q, worker, job, driver } = setup(new Queue(path));
      try {
        q.receive(opened(9));
        q.note(9, "tabs", "approved", "internal-source", "editor", "shared");
        const expires = Date.now() + 60000;
        driver.reuse = {
          authority: "fixture",
          read: () => ({
            authority: "fixture",
            record: 4,
            note: 1,
            originIssue: 9,
            feature: "tabs",
            source: "internal-source",
            summary: "shared",
            actor: 2,
            issue: 7,
            attempt: 1,
            expires,
          }),
        };
        driver.inspect = (r) =>
          r.role === role ? ask(r) : Promise.resolve(evidence(r));
        eq(await runRoleFlow(q, worker, job, driver), "blocked");
        const pending = q.roles.latestQuestion(7)!;
        eq(q.roles.decide(admin, job, 41, 1, "choice", pending.source), true);
        eq(q.roles.latestQuestion(7)?.decision?.id, 41);
      } finally {
        q.close();
      }
      const restored = new Queue(path);
      try {
        const prior = restored.roles.latestQuestion(7)!;
        eq(prior.decision?.id, 41);
        const db = new DatabaseSync(path);
        try {
          const original = db.prepare(
            "SELECT detail FROM role_observations WHERE question IS NOT NULL",
          ).get()!;
          db.exec(
            "UPDATE role_observations SET detail=json_remove(detail,'$.reuse') WHERE question IS NOT NULL",
          );
          eq(restored.roles.latestQuestion(7)?.decision, null);
          eq(restored.roles.latestQuestion(7)?.source, "");
          db.prepare(
            "UPDATE role_observations SET detail=? WHERE question IS NOT NULL",
          ).run(original.detail);
          db.exec("UPDATE knowledge SET actor='different' WHERE id=1");
          eq(restored.roles.latestQuestion(7)?.source, "");
          db.exec("UPDATE knowledge SET actor='editor' WHERE id=1");
        } finally {
          db.close();
        }
        restored.note(9, "other", "approved", "other", "editor", "unrelated");
        eq(restored.roles.latestQuestion(7)?.decision?.id, 41);
        restored.note(9, "tabs", "obsolete", "changed", "editor", "obsolete");
        const current = restored.roles.latestQuestion(7)!;
        eq(current.decision, null);
        eq(current.needsReconfirmation, true);
        eq(current.source === prior.source, false);
        eq(current.source.includes("internal-source"), false);
        const next = new Worker(restored, new MockGVisor());
        restored.rank(7, 0, "op", "human");
        const retry = next.start()!;
        eq(retry.issue, 7);
        eq(
          await runRoleFlow(restored, next, retry, driverFixture().driver),
          "blocked",
        );
        eq(
          restored.roles.decide(admin, retry, 42, 1, "old", prior.source),
          false,
        );
        const origin = "https://dashboard.invalid";
        const api = dashboardApi({
          origin,
          queue: restored,
          worker: next,
          identify: () => adminWithView,
        });
        const adminWithView = {
          id: "admin",
          grants: ["view", "decision"] as const,
        };
        const response = await api(
          new Request(origin + "/api", {
            method: "POST",
            headers: {
              origin,
              "content-type": "text/plain",
              "x-steward-command": crypto.randomUUID(),
              "x-steward-revision": String(restored.revision(7)),
            },
            body: "/choose #7 " + current.source + " 0 revised",
          }),
        );
        eq(response.status, 200);
        eq(restored.roles.latestQuestion(7)?.decision?.choice, 0);
        const subsequent = next.start()!;
        eq(subsequent.issue, 7);
        const driver2 = driverFixture().driver;
        driver2.open = (r) => fake("retry/" + r.role, [], []);
        eq(await runRoleFlow(restored, next, subsequent, driver2), "qa");
        eq(restored.outbox.pending("github").length, 1);
        if (role === "implement") {
          restored.note(9, "tabs", "conflict", "changed", "editor", "changed");
          eq(restored.get(7)?.hold, "spec");
          eq(restored.outbox.pending("github").length, 0);
        }
        restored.github.observe({
          issue: 9,
          action: "edited",
          state: "open",
          assigned: false,
          delivery: "new",
          updatedAt: "2026-12-01T00:00:00Z",
        });
        eq(restored.roles.latestQuestion(7)?.decision, null);
        if (role === "investigate") {
          const unexpected = (): never => {
            throw Error("No PR should be inspected");
          };
          const sweep = await reviewFormalPage(restored, {
            limit: 1,
            timeoutMs: 1000,
            inputs: {
              caseFile: unexpected,
              pullState: unexpected,
              change: unexpected,
              definition: unexpected,
              runs: unexpected,
              verification: unexpected,
              review: unexpected,
              results: unexpected,
              index: unexpected,
              original: unexpected,
            },
          }, new AbortController().signal);
          eq(sweep.invalidated, 1);
          eq(restored.get(7)?.hold, "spec");
          eq(restored.outbox.pending("github").length, 0);
        }
        eq(restored.roles.pendingChoice(7), undefined);
      } finally {
        restored.close();
        Deno.removeSync(path);
      }
    },
  );
}
for (const phase of ["before-open", "before-prompt", "before-qa"]) {
  Deno.test(
    "管理先への同期照合中に契約が失効したら処理を進めない " + phase,
    async () => {
      const { q, worker, job, host, driver, openedRoles, prompts } = setup();
      const inventory = host.inventory.bind(host);
      let available = true;
      host.inventory = () => {
        if (phase === "before-prompt" && q.sessions().length === 1) {
          available = false;
        }
        if (phase === "before-qa" && q.caseRecord(job, "proposal")) {
          available = false;
        }
        return inventory();
      };
      if (phase === "before-open") {
        const run = worker.runACP.bind(worker);
        worker.runACP = (...args) => {
          host.inventory = () => {
            available = false;
            return inventory();
          };
          return run(...args);
        };
      }
      driver.quotaAvailable = () => available;
      try {
        eq(await runRoleFlow(q, worker, job, driver), "blocked");
        eq(q.get(7)?.hold, "quota");
        eq(prompts.length, phase === "before-qa" ? 5 : 0);
        if (phase === "before-open") eq(openedRoles.length, 0);
        eq(q.outbox.pending("github").length, 0);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("初回の所有確認に費やした時間も役割全体の期限に含め、期限後は会話を開かない", async () => {
  const { q, worker, host, job, driver, openedRoles } = setup();
  const inventory = host.inventory.bind(host);
  let delayed = false;
  host.inventory = () => {
    if (!delayed) {
      delayed = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    return inventory();
  };
  driver.timeoutMs = 60;
  try {
    const result = await runRoleFlow(q, worker, job, driver);
    eq(delayed, true);
    eq(openedRoles.length, 0);
    eq(result, "blocked");
    eq(q.get(7)?.reason, "role flow timed out");
    eq(q.get(7)?.hold, "interrupted");
    eq(host.active, undefined);
    eq(q.roles.observations(job).length, 0);
  } finally {
    q.close();
  }
});
