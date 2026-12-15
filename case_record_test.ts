import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { opened, sample } from "./demo.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

const baseline = {
  os: "Windows",
  version: "mock-1",
  steps: ["タブを固定", "再起動"],
  actual: "固定が解除",
  expected: "固定を維持",
  impact: "起動のたびに設定が必要",
  reproduced: true,
  before: "fixture/1 で失敗",
  criteria: ["再起動後も固定", "通常タブは固定されない"],
};
const chosen = {
  plan: "タブごとに状態を復元",
  accepted: true,
  reason: "通常タブに影響しない",
  decidedBy: "mock-maintainer",
};
const proposal = {
  cause: "固定状態が復元されない",
  approaches: [
    {
      ...chosen,
      plan: "全て固定",
      accepted: false,
      reason: "通常タブにも適用される",
    },
    chosen,
  ],
  fix: "復元時に保存済みの状態を適用",
  after: "fixture/1 で固定と通常の両方を確認",
  risks: "他の OS は未確認",
  sha: sample.sha,
  regression: "test/pinned-tabs",
};

function setup() {
  const q = new Queue(), host = new MockGVisor(), worker = new Worker(q, host);
  q.receive(opened(1));
  return { q, host, worker, job: worker.start()! };
}

Deno.test("調査記録は順序と必須項目を検証し、欠落・未採用・再登録を拒否する", () => {
  const { q, worker, job } = setup();
  try {
    eq(recordProposal(q, job, proposal), false);
    for (const key of Object.keys(baseline)) {
      eq(recordBaseline(q, job, { ...baseline, [key]: " " }), false);
    }
    eq(recordBaseline(q, job, { ...baseline, steps: [] }), false);
    eq(recordBaseline(q, job, { ...baseline, criteria: ["x", ""] }), false);
    eq(recordBaseline(q, job, baseline), true);
    eq(recordBaseline(q, job, baseline), false);
    for (const key of Object.keys(proposal)) {
      eq(recordProposal(q, job, { ...proposal, [key]: "" }), false);
    }
    for (
      const approaches of [
        [],
        [{ ...chosen, accepted: false }],
        [{ ...chosen, accepted: "true" }],
        [chosen, null],
        [chosen, { ...chosen, decidedBy: "" }],
        [{ ...chosen, reason: " " }],
      ]
    ) {
      eq(recordProposal(q, job, { ...proposal, approaches }), false);
    }
    eq(recordProposal(q, job, { ...proposal, sha: "abc" }), false);
    eq(submitProposal(q, worker, job, "branch"), false);
    eq(recordProposal(q, job, proposal), true);
    eq(recordProposal(q, job, { ...proposal, sha: "f".repeat(40) }), false);
    eq(submitProposal(q, worker, job, " "), false);
    eq(submitProposal(q, worker, job, "branch"), true);
    eq(q.get(1)?.sha, sample.sha);
    eq(submitProposal(q, worker, job, "branch"), false);
  } finally {
    q.close();
  }
});

Deno.test("再現未確認の結果を残し、再着手時には前の試行の記録を流用しない", () => {
  const { q, worker, job } = setup();
  try {
    eq(
      recordBaseline(q, job, {
        ...baseline,
        reproduced: false,
        before: "再現せず",
      }),
      true,
    );
    eq(recordProposal(q, job, proposal), false);
    eq(
      worker.stop(job, "saved", { stage: "blocked", reason: "追加情報待ち" }),
      true,
    );
    eq(q.resume(1, "new-info", "手順の補足"), true);
    const next = worker.start()!;
    eq(q.caseRecord(job, "baseline")?.reproduced, false);
    eq(q.caseRecord(next, "baseline"), undefined);
    eq(recordProposal(q, next, proposal), false);
    eq(recordBaseline(q, next, baseline), true);
    eq(recordProposal(q, next, proposal), true);
    eq(submitProposal(q, worker, job, "old"), false);
    q.setMode("emergency");
    eq(submitProposal(q, worker, next, "new"), false);
    eq(q.stopPlan(next), null);
  } finally {
    q.close();
  }
});

Deno.test("台帳の許可項目と PR 用要約を区別し、削除確認後に保存済み SHA を一度だけ予約", () => {
  const { q, worker, host, job } = setup();
  try {
    eq(recordBaseline(q, job, { ...baseline, raw: "unused" }), true);
    const input = {
      ...proposal,
      raw: "unused",
      approaches: proposal.approaches.map((a) => ({ ...a, extra: "unused" })),
    };
    eq(recordProposal(q, job, input), true);
    input.sha = "b".repeat(40);
    const records = q.outbox.pending().filter((op) =>
      ["baseline", "proposal"].includes(op.event)
    );
    eq(records.length, 4);
    eq(records.every((op) => ["jira", "confluence"].includes(op.target)), true);
    eq(JSON.stringify(records).includes("unused"), false);
    eq(
      JSON.stringify(q.caseRecord(job, "proposal")).includes(chosen.decidedBy),
      true,
    );
    host.confirm = false;
    eq(submitProposal(q, worker, job, "saved"), false);
    eq(submitProposal(q, worker, job, "other"), false);
    eq(q.get(1)?.stage, "working");
    const github = () =>
      q.outbox.pending().filter((op) => op.target === "github");
    eq(github().length, 0);
    host.confirm = true;
    const restarted = new Worker(q, host);
    eq(restarted.recover(), true);
    eq(restarted.recover(), false);
    eq(q.get(1)?.stage, "qa");
    eq(q.get(1)?.checkpoint, "saved");
    eq(q.get(1)?.sha, sample.sha);
    eq(github().length, 1);
    const { payload } = github()[0];
    eq(payload.includes(proposal.regression), true);
    eq(payload.includes(chosen.decidedBy), false);
    eq(payload.includes(proposal.approaches[0].plan), false);
  } finally {
    q.close();
  }
});

Deno.test("掲載できない調査要約は書き直せるように履歴・予約の確定前に拒否", () => {
  const { q, job } = setup();
  try {
    const initial = q.revision(job.issue), pending = q.outbox.pending().length;
    for (
      const invalid of [
        { steps: ["step\n2"] },
        { actual: "a".repeat(10001) },
        { criteria: ["A\u2028B"] },
        { before: "x\ud800" },
      ]
    ) eq(recordBaseline(q, job, { ...baseline, ...invalid }), false);
    eq(q.revision(job.issue), initial);
    eq(q.outbox.pending().length, pending);
    eq(
      recordBaseline(q, job, { ...baseline, actual: "a".repeat(10000) }),
      true,
    );
    const revision = q.revision(job.issue);
    for (
      const invalid of [{ decidedBy: "a".repeat(161) }, { reason: "a\tb" }, {
        plan: "plan\u2029next",
      }]
    ) {
      eq(
        recordProposal(q, job, {
          ...proposal,
          approaches: [{ ...chosen, ...invalid }],
        }),
        false,
      );
    }
    eq(q.revision(job.issue), revision);
    eq(q.outbox.pending().length, pending + 2);
    eq(
      recordProposal(q, job, {
        ...proposal,
        approaches: [{ ...chosen, decidedBy: "a".repeat(160) }],
      }),
      true,
    );
  } finally {
    q.close();
  }
});

Deno.test("個々の欄が短くてもエスケープ後の調査記録が容量を超えれば確定しない", () => {
  const { q, job } = setup();
  try {
    const large = "&".repeat(10000);
    eq(
      recordBaseline(q, job, { ...baseline, steps: Array(21).fill(large) }),
      false,
    );
    eq(recordBaseline(q, job, baseline), true);
    eq(
      recordProposal(q, job, {
        ...proposal,
        approaches: Array(11).fill({ ...chosen, reason: large, plan: large }),
      }),
      false,
    );
    eq(recordProposal(q, job, proposal), true);
  } finally {
    q.close();
  }
});
