import type { Transport } from "./acp.ts";
import { opened, sample } from "./demo.ts";
import { knowledgeFor } from "./knowledge.ts";
import { Queue, REPO } from "./queue.ts";
import {
  type RoleDriver,
  type RoleEvidence,
  runRoleFlow,
} from "./role_flow.ts";
import { type Question, type Role, sequence } from "./role_ledger.ts";
import { monitorRoles } from "./role_monitor.ts";
import { Supervisor } from "./supervisor.ts";
import { key, MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const baseline = {
  os: "Windows",
  version: "mock-1",
  steps: ["reload"],
  actual: "missing",
  expected: "retained",
  impact: "repeat setup",
  reproduced: true,
  before: "failed before change",
  criteria: ["saved", "no duplicates"],
};
const proposal = {
  sha: sample.sha,
  cause: "lost state",
  fix: "restore tabs",
  after: "restored",
  risks: "other platforms",
  regression: "pinned-tabs",
  approaches: [{
    plan: "restore",
    accepted: true,
    reason: "preserve",
    decidedBy: "operator",
  }],
};
const question: Question = {
  kind: "compatibility",
  options: [
    { proposal: "keep legacy", impact: "more maintenance" },
    { proposal: "require migration", impact: "upgrade required" },
  ],
};
const admin = { id: "operator", grants: ["decision"] as const };
const modelOutput = "synthetic-model-only";
const report = "synthetic-untrusted-report";
type Request = Parameters<RoleDriver["inspect"]>[0];

function evidence(request: Request): RoleEvidence {
  const proof = { ...request, receipt: request.run + "/" + request.role };
  switch (request.role) {
    case "triage":
      return { ...proof, role: request.role, outcome: "eligible" };
    case "investigate":
      return {
        ...proof,
        role: request.role,
        outcome: "investigated",
        specification: "spec/7",
        implementation: "file/7",
        baseline,
      };
    case "implement":
      return {
        ...proof,
        role: request.role,
        outcome: "changed",
        sha: sample.sha,
        diff: "synthetic diff",
      };
    case "verify":
      return {
        ...proof,
        role: request.role,
        outcome: "verified",
        passed: baseline.criteria,
        regressionPassed: true,
        evidence: "regression result",
      };
    case "review":
      return {
        ...proof,
        role: request.role,
        outcome: "approved",
        unresolvedMajor: 0,
        proposal,
      };
  }
}

function fake(
  sessionId: string,
  prompts: string[],
  loaded: string[],
): Transport {
  let pipe!: ReadableStreamDefaultController<Uint8Array>;
  const output = new ReadableStream<Uint8Array>({
    start(c) {
      pipe = c;
    },
  });
  const input = new WritableStream<Uint8Array>({
    write(bytes) {
      const { id, method, params } = JSON.parse(
        new TextDecoder().decode(bytes),
      );
      const send = (frame: object) =>
        pipe.enqueue(new TextEncoder().encode(
          JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n",
        ));
      if (method === "initialize") {
        send({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          },
        });
      }
      if (method === "session/new") send({ id, result: { sessionId } });
      if (method === "session/load") {
        loaded.push(params.sessionId);
        send({ id, result: {} });
      }
      if (method === "session/prompt") {
        prompts.push(params.prompt[0].text);
        send({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: JSON.stringify({
                  outcome: "approved",
                  note: modelOutput,
                  proposal,
                }),
              },
            },
          },
        });
        send({ id, result: { stopReason: "end_turn" } });
      }
    },
  });
  return {
    input,
    output,
    stop() {
      pipe.close();
      return Promise.resolve();
    },
  };
}

function setup(q = new Queue(), host = new MockGVisor()) {
  q.receive(opened(7));
  const worker = new Worker(q, host);
  const job = worker.start()!;
  return { q, worker, host, job, ...driverFixture() };
}

function driverFixture() {
  const openedRoles: Role[] = [], prompts: string[] = [], loaded: string[] = [];
  const requests: Request[] = [];
  const abort = new AbortController();
  const driver: RoleDriver = {
    cwd: "/work",
    report,
    signal: abort.signal,
    checkpoint: "saved",
    actors: { triage: 1, investigate: 2, implement: 3, verify: 4, review: 5 },
    quotaAvailable: () => true,
    open({ role }) {
      openedRoles.push(role);
      return fake("session/" + role, prompts, loaded);
    },
    inspect(request) {
      requests.push(request);
      return Promise.resolve(evidence(request));
    },
  };
  return {
    driver,
    abort,
    openedRoles,
    prompts,
    loaded,
    requests,
  };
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
