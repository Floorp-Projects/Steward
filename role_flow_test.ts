import type { Transport } from "./acp.ts";
import { opened, sample } from "./demo.ts";
import { knowledgeFor } from "./knowledge.ts";
import { Queue } from "./queue.ts";
import {
  type RoleDriver,
  type RoleEvidence,
  runRoleFlow,
} from "./role_flow.ts";
import { type Question, type Role, sequence } from "./role_ledger.ts";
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
    q,
    worker,
    host,
    job,
    driver,
    abort,
    openedRoles,
    prompts,
    loaded,
    requests,
  };
}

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

Deno.test("同じ実装・検証・レビュー担当や同じ ACP セッションを拒む", async () => {
  for (const [verify, review] of [[3, 5], [4, 3], [4, 4], [4, 5]]) {
    const { q, job, worker, driver, prompts } = setup();
    try {
      driver.actors = { ...driver.actors, verify, review };
      driver.open = () => fake("same-session", prompts, []);
      eq(await runRoleFlow(q, worker, job, driver), "blocked");
      eq(prompts.length, verify === 4 && review === 5 ? 1 : 0);
      eq(q.caseRecord(job, "baseline"), undefined);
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
