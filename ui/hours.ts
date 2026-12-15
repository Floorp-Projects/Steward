// One aggregate per seven calendar days. All inputs and outputs are minutes.
export const fields = [
  "investigation",
  "review",
  "rework",
  "supervision",
  "research",
  "release",
] as const;
const keys = [...fields, "maintenance", "researchAndRelease"] as const;
type Key = typeof keys[number];
type Totals = Record<Key, number>;
export type Week = { start: string } & Record<typeof fields[number], number>;
const weekMs = 7 * 24 * 60 * 60 * 1000;

function totals(value: (key: Key) => number): Totals {
  return Object.fromEntries(keys.map((key) => [key, value(key)])) as Totals;
}

function period(input: unknown) {
  if (!Array.isArray(input) || !input.length) {
    return { ok: false, reason: "empty" } as const;
  }
  const starts: number[] = [];
  const sum = totals(() => 0);
  for (const row of input) {
    if (
      !row || typeof row !== "object" || Array.isArray(row) ||
      Object.keys(row).length !== fields.length + 1 ||
      !["start", ...fields].every((key) => Object.hasOwn(row, key))
    ) {
      return { ok: false, reason: "fields" } as const;
    }
    const { start } = row;
    if (
      typeof start !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
      start.startsWith("0000-")
    ) return { ok: false, reason: "date" } as const;
    const day = Date.parse(start + "T00:00:00Z");
    if (
      !Number.isFinite(day) ||
      new Date(day).toISOString().slice(0, 10) !== start
    ) {
      return { ok: false, reason: "date" } as const;
    }
    starts.push(day);
    for (const key of fields) {
      const n = row[key];
      if (!Number.isSafeInteger(n) || n < 0) {
        return { ok: false, reason: "minutes" } as const;
      }
      sum[key] += n;
    }
  }
  sum.maintenance = sum.investigation + sum.review + sum.rework +
    sum.supervision;
  sum.researchAndRelease = sum.research + sum.release;
  if (!keys.every((key) => Number.isSafeInteger(sum[key]))) {
    return { ok: false, reason: "minutes" } as const;
  }
  starts.sort((a, b) => a - b);
  for (let i = 1; i < starts.length; i++) {
    const interval = starts[i] - starts[i - 1];
    if (!interval) return { ok: false, reason: "duplicate" } as const;
    if (interval !== weekMs) return { ok: false, reason: "interval" } as const;
  }
  return {
    ok: true,
    first: starts[0],
    end: starts[starts.length - 1] + weekMs,
    weeks: starts.length,
    mean: totals((key) => sum[key] / starts.length),
  } as const;
}

export function validWeek(row: unknown): row is Week {
  return period([row]).ok;
}

// Periods may differ in length or omit a rollout interval between them.
// Missing weeks within either period must not be imputed as zero.
export function compareHours(before: unknown, after: unknown) {
  const a = period(before);
  if (!a.ok) return { ...a, period: "before" } as const;
  const b = period(after);
  if (!b.ok) return { ...b, period: "after" } as const;
  if (b.first < a.end) return { ok: false, reason: "order" } as const;
  return {
    ok: true,
    beforeWeeks: a.weeks,
    afterWeeks: b.weeks,
    before: a.mean,
    after: b.mean,
    difference: totals((key) => b.mean[key] - a.mean[key]),
  } as const;
}
export function parseWeek(start: string, values: string[]): Week | null {
  if (values.length !== fields.length) return null;
  const entries = values.map((value) => {
    const match = /^([a-z]+)=(0|[1-9][0-9]*)$/.exec(value);
    return match ? [match[1], Number(match[2])] : ["", NaN];
  });
  const week = { start, ...Object.fromEntries(entries) };
  return validWeek(week) ? week : null;
}
