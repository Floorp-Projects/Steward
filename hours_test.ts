import { compareHours, type Week } from "./hours.ts";

const zero: Week = {
  start: "2028-02-22",
  investigation: 0,
  review: 0,
  rework: 0,
  supervision: 0,
  research: 0,
  release: 0,
};
const next = { ...zero, start: "2028-02-29" };

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("期間の長さと入力順が違っても、週平均と導入後から導入前を引いた差を分単位で返す", () => {
  const before = [
    {
      ...next,
      investigation: 120,
      review: 30,
      rework: 10,
      supervision: 20,
      research: 90,
      release: 40,
    },
    {
      ...zero,
      investigation: 61,
      review: 30,
      rework: 20,
      supervision: 10,
      research: 120,
      release: 0,
    },
  ];
  const after = [
    {
      ...zero,
      start: "2028-03-14",
      investigation: 60,
      review: 35,
      rework: 5,
      supervision: 20,
      research: 130,
      release: 30,
    },
  ];
  const result = compareHours(before, after);
  if (!result.ok) throw Error(result.reason);
  eq(result.beforeWeeks, 2);
  eq(result.afterWeeks, 1);
  eq(result.before.maintenance, 150.5);
  eq(result.after.maintenance, 120);
  eq(result.difference.maintenance, -30.5);
  eq(result.difference.investigation, -30.5);
  eq(result.difference.review, 5);
  eq(result.difference.rework, -10);
  eq(result.difference.supervision, 5);
  eq(result.difference.research, 25);
  eq(result.difference.release, 10);
  eq(result.difference.researchAndRelease, 35);
  eq(before[0].start, next.start);
});

Deno.test("全項目 0 分は有効で、未記録・型違い・追加項目・精度を失う合計は集計しない", () => {
  const result = compareHours([zero], [next]);
  if (!result.ok) throw Error(result.reason);
  eq(result.before.maintenance, 0);
  eq(result.difference.researchAndRelease, 0);
  for (
    const input of [
      null,
      [],
      [null],
      [{ start: zero.start }],
      [{ ...zero, extra: "private" }],
      [{ ...zero, review: Number.MAX_SAFE_INTEGER, rework: 1 }],
      ...[undefined, null, -1, 0.5, "0", NaN, Infinity].map((
        review,
      ) => [{ ...zero, review }]),
    ]
  ) {
    const rejected = compareHours(input, [next]);
    eq(rejected.ok, false);
    eq("before" in rejected, false);
    eq(JSON.stringify(rejected).includes("private"), false);
  }
});

Deno.test("日付の補正、重複週、期間内の空白・重なり、導入前後の逆転を拒否", () => {
  for (
    const start of [
      "2027-02-29",
      "2028-02-30",
      "2028-2-22",
      "2028-02-22T00:00:00Z",
    ]
  ) {
    eq(compareHours([{ ...zero, start }], [next]).ok, false);
  }
  const later = { ...zero, start: "2028-04-04" };
  for (const start of [zero.start, "2028-02-28", "2028-03-07"]) {
    eq(compareHours([zero, { ...zero, start }], [later]).ok, false);
  }
  eq(compareHours([zero], [zero]).ok, false);
  eq(compareHours([zero], [{ ...zero, start: "2028-02-28" }]).ok, false);
  eq(compareHours([next], [zero]).ok, false);
  eq(compareHours([zero], [next, next]).ok, false);
});
