type Bucket = {
  open: number;
  oldestSeconds: number | null;
  unknownAge: number;
};
type Metrics = {
  newIssues: Bucket;
  backlog: Bucket;
  firstReview: {
    count: number;
    meanSeconds: number | null;
    meanWorkingSeconds: number | null;
    meanWaitingSeconds: number | null;
  };
  postQaClaims: number;
  resumed: number;
  reopened: number;
};
type Delivery = {
  target: string;
  pending: number;
  uncertain: number;
  exhausted: number;
};

type Usage = {
  cpu: number;
  memoryMiB: number;
  diskMiB: number;
  seconds: number;
};
export type Summary = {
  branchChecks?: number;
  branchRejected?: number;
  resources: { issue: number; usage: Usage; limits: Usage } | null;
  pending: number;
  delivery: Delivery[];
  metrics: Metrics;
};

const units = [
  ["日", 86400],
  ["時間", 3600],
  ["分", 60],
  ["秒", 1],
] as const;

export function resourceRows(sample: Summary["resources"]) {
  if (!sample) return [];
  const { usage, limits } = sample;
  return [
    { label: "CPU", value: usage.cpu + " / " + limits.cpu + " コア" },
    {
      label: "メモリ",
      value: usage.memoryMiB + " / " + limits.memoryMiB + " MiB",
    },
    {
      label: "ディスク",
      value: usage.diskMiB + " / " + limits.diskMiB + " MiB",
    },
    {
      label: "実行時間",
      value: duration(usage.seconds) + " / " + duration(limits.seconds),
    },
  ];
}

export function duration(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return "未計測";
  }
  if (seconds === 0) return "0秒";
  if (seconds < 1) return "1秒未満";
  let rest = Math.round(seconds);
  const parts: string[] = [];
  for (const [unit, size] of units) {
    const value = Math.floor(rest / size);
    if (value) parts.push(value + unit);
    if (parts.length === 2) break;
    rest %= size;
  }
  return parts.join(" ");
}

export function serviceRows(delivery: Delivery[]) {
  const services = {
    github: "GitHub",
    jira: "Jira",
    confluence: "Confluence",
    discord: "Discord",
  };
  return Object.entries(services).map(([target, name]) => {
    const row = delivery.find((item) => item.target === target);
    return {
      name,
      pending: row?.pending ?? 0,
      uncertain: row?.uncertain ?? 0,
      exhausted: row?.exhausted ?? 0,
    };
  });
}

export function flowSummary(metrics: Metrics) {
  const { newIssues, backlog, firstReview } = metrics;
  const queue = (name: string, group: Bucket) => ({
    name,
    open: group.open,
    oldest: duration(group.oldestSeconds),
    unknownAge: group.unknownAge,
  });
  return {
    queues: [queue("新規", newIssues), queue("既存", backlog)],
    review: [
      { label: "受付からの経過", value: duration(firstReview.meanSeconds) },
      {
        label: "作業枠の占有",
        value: duration(firstReview.meanWorkingSeconds),
      },
      { label: "待機", value: duration(firstReview.meanWaitingSeconds) },
    ],
    activity: [
      { label: "初回 QA 後の再着手", value: metrics.postQaClaims + "回" },
      { label: "回答・保留後の再開", value: metrics.resumed + "回" },
      { label: "完了後の再開", value: metrics.reopened + "回" },
    ],
  };
}
