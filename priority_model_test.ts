import { priorityModel, type PriorityRules } from "./priority_model.ts";
function check(v: unknown): asserts v {
  if (!v) throw Error("Unexpected priority assessment");
}
const rules: PriorityRules = {
  points: {
    severity: { minor: 0, major: 4 },
    impact: { narrow: 0, broad: 3 },
    frequency: { rare: 0, always: 2 },
    workaround: { available: 0, none: 1 },
    release: { none: 0, blocked: 6 },
  },
  aging: [{ seconds: 60, points: 1 }, { seconds: 600, points: 2 }],
  minimum: [12, 9, 6, 3],
};
const facts = {
  severity: "major",
  impact: "narrow",
  frequency: "rare",
  workaround: "none",
  release: "none",
};
Deno.test("審査した設定の境界、全要因、経過の上限と優先度の根拠を再現できる", () => {
  const copy = structuredClone(rules), model = priorityModel(copy);
  copy.minimum[2] = 4;
  copy.aging[0].points = 9;
  copy.points.severity.major = 40;
  check(model.digest === priorityModel(rules).digest);
  const equivalent = structuredClone(rules);
  equivalent.points.severity = { major: 4, minor: 0 };
  check(model.digest === priorityModel(equivalent).digest);
  equivalent.points.frequency.always = 3;
  check(model.digest !== priorityModel(equivalent).digest);
  const assess = (ageSeconds: number, values = {}) =>
    model.evaluate({ ...facts, ...values, ageSeconds });
  check(assess(59).priority === 3 && assess(60).priority === 2);
  check(
    assess(599).score === 6 && assess(600).score === 7 &&
      assess(999999).score === 7,
  );
  check(assess(60, { impact: "broad" }).priority === 1);
  check(assess(60, { release: "blocked" }).priority === 0);
  check(assess(0, { frequency: "always" }).score === 7);
  const low = assess(600, { severity: "minor", workaround: "available" });
  check(low.priority === 4 && low.score === 0 && low.points.age === 0);
  const record = assess(60);
  check(
    record.points.severity === 4 && record.points.workaround === 1 &&
      record.points.age === 1 && record.score === 6,
  );
});
Deno.test("設定の矛盾、欠落、未定義の分類、点数の桁あふれは順位を推測しない", () => {
  const failed = (fn: () => unknown) => {
    try {
      fn();
    } catch {
      return true;
    }
    return false;
  };
  for (
    const change of [
      { minimum: [9, 9, 6, 3] },
      { minimum: [9, 6, 3] },
      { minimum: [9, 6, 3, 0] },
      { aging: [{ seconds: 0, points: 2 }] },
      { aging: [{ seconds: 1, points: 2 }, { seconds: 1, points: 3 }] },
      { aging: [{ seconds: 1, points: 3 }, { seconds: 2, points: 2 }] },
      ...[{}, { major: 1 }, { minor: 1, major: 1 }, { minor: -1, major: 1 }, {
        minor: 0,
        major: 1.5,
      }, { minor: 0, major: Number.MAX_SAFE_INTEGER }].map((severity) => ({
        points: { ...rules.points, severity },
      })),
    ]
  ) {
    check(
      failed(() => priorityModel({ ...rules, ...change } as PriorityRules)),
    );
  }
  const model = priorityModel(rules);
  for (
    const severity of ["major ", "unknown", "constructor", "__proto__", ""]
  ) {
    check(
      failed(() => model.evaluate({ ...facts, severity, ageSeconds: 1 })),
    );
  }
  check(failed(() => model.evaluate({ ...facts, ageSeconds: -1 })));
});
