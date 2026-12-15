import { priorityModel } from "../priority_model.ts";
import type { RankingOptions } from "../priority_monitor.ts";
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
export const policy = priorityModel(rules).digest;
export const factors = {
  severity: "major",
  impact: "major",
  frequency: "major",
  workaround: "major",
  release: "minor",
};
export const config: RankingOptions = {
  authority: "private-ranking",
  rules,
  limit: 3,
  timeoutMs: 500,
  read: (subject) =>
    Promise.resolve({
      ...subject,
      record: subject.issue,
      authority: "private-ranking",
      policy,
      factors,
      expires: Date.now() + 60000,
    }),
};
