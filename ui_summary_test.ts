import { snapshot } from "./controls.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { defaults } from "./worker.ts";
import {
  duration,
  flowSummary,
  resourceRows,
  serviceRows,
} from "./ui/summary.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("経過時間は未計測とゼロを区別し、秒から日まで表示する", () => {
  for (const input of [null, NaN, -1, Infinity]) eq(duration(input), "未計測");
  eq(duration(0), "0秒");
  eq(duration(0.3), "1秒未満");
  eq(duration(59.8), "1分");
  eq(duration(65), "1分 5秒");
  eq(duration(3660), "1時間 1分");
  eq(duration(90000), "1日 1時間");
});

Deno.test("送信予約はサービス別に照合待ちと上限到達を含め、予約のないサービスも表示する", () => {
  const rows = serviceRows([
    { target: "discord", pending: 7, uncertain: 3, exhausted: 1 },
    { target: "github", pending: 1, uncertain: 0, exhausted: 0 },
  ]);
  eq(rows.map((r) => r.name).join(), "GitHub,Jira,Confluence,Discord");
  eq(rows[0].pending, 1);
  eq(rows[1].pending, 0);
  eq(rows[3].pending, 7);
  eq(rows[3].uncertain, 3);
  eq(rows[3].exhausted, 1);
});

Deno.test("管理 API の滞留と累積件数を読み、計測対象のない初回レビューは未計測とする", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    q.receive(opened(2), true);
    q.receive(opened(3), false, "held", "security");
    const data = snapshot(q, { id: "viewer", grants: ["view"] });
    const { queues, review, activity } = flowSummary(data.metrics);
    eq(queues[0].open, 1);
    eq(queues[1].open, 1);
    eq(review[0].value, "未計測");
    eq(
      serviceRows(data.delivery).find((r) => r.name === "Discord")?.pending,
      2,
    );
    eq(activity[0].value, "0回");
    const sample = flowSummary({
      ...data.metrics,
      postQaClaims: 3,
      resumed: 2,
      reopened: 1,
      backlog: { open: 4, oldestSeconds: 60, unknownAge: 1 },
      firstReview: {
        count: 2,
        meanSeconds: 90,
        meanWorkingSeconds: 30,
        meanWaitingSeconds: 60,
      },
    });
    eq(sample.review.map((x) => x.value).join(), "1分 30秒,30秒,1分");
    eq(sample.queues[1].oldest, "1分");
    eq(sample.queues[1].unknownAge, 1);
    eq(sample.activity.map((x) => x.value).join(), "3回,2回,1回");
  } finally {
    q.close();
  }
});

Deno.test("現在の作業枠の資源だけを表示し、不明値をゼロに置き換えない", () => {
  const q = new Queue(), user = { id: "viewer", grants: ["view"] } as const;
  const sample = {
    generation: "1/1",
    limits: defaults,
    usage: {
      cpu: 0.5,
      memoryMiB: 0,
      diskMiB: 80,
      seconds: 60,
      extra: "private",
    },
  };
  try {
    q.receive(opened(1));
    eq(snapshot(q, user, sample).resources, null);
    const job = q.claim()!;
    eq(snapshot(q, user).resources, null);
    eq(snapshot(q, user, { ...sample, generation: "1/2" }).resources, null);
    eq(
      snapshot(q, user, { ...sample, usage: { ...sample.usage, cpu: NaN } })
        .resources,
      null,
    );
    const data = snapshot(q, user, sample);
    eq(JSON.stringify(data).includes("private"), false);
    eq(data.resources?.issue, 1);
    eq(resourceRows(data.resources).length, 4);
    eq(resourceRows(data.resources)[1].value, "0 / 4096 MiB");
    eq(resourceRows(data.resources)[3].value, "1分 / 30分");
    q.prepareStop(job, "stop", { stage: "blocked", reason: "pause" });
    eq(snapshot(q, user, sample).jobs[0].stopping, true);
    q.release(job, "stop", { stage: "blocked", reason: "pause" });
    eq(snapshot(q, user, sample).resources, null);
    eq(resourceRows(null).length, 0);
  } finally {
    q.close();
  }
});
