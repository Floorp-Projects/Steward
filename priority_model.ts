import { createHash } from "node:crypto";
import type { Factors } from "./triage.ts";

export const priorityAxes = [
  "severity",
  "impact",
  "frequency",
  "workaround",
  "release",
] as const;
export type PriorityRules = {
  points: Record<keyof Factors, Record<string, number>>;
  aging: { seconds: number; points: number }[];
  // Inclusive lower scores for P0, P1, P2 and P3. All lower scores yield P4.
  minimum: [number, number, number, number];
};
function requireValid(value: unknown): asserts value {
  if (!value) throw Error("Unverified ranking rules or inputs");
}
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;

// No built-in weights. Freeze a canonical copy so later edits cannot alter
// the procedure between evidence review and the queue transaction.
export function priorityModel(rules: PriorityRules) {
  const { points, aging } = rules;
  requireValid(
    Array.isArray(rules.minimum) && rules.minimum.length === 4 &&
      Array.isArray(aging) && aging.length > 0,
  );
  const minimum = [...rules.minimum];
  requireValid(
    minimum.every((n, i) => natural(n) && n > 0 && (!i || n < minimum[i - 1])),
  );
  let total = 0;
  const tables = priorityAxes.map((axis) => {
    requireValid(Object.hasOwn(points, axis));
    const table = points[axis];
    const options = Object.keys(table).sort();
    let min = Infinity, max = 0;
    const entries = options.map((key) => {
      const score = table[key];
      requireValid(
        key.length && key === key.trim() &&
          !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(key) && natural(score),
      );
      min = Math.min(min, score);
      max = Math.max(max, score);
      return [key, score] as const;
    });
    requireValid(max > min);
    total += max;
    return { axis, values: new Map(entries) };
  });
  const bands = Array.from(
    aging,
    ({ seconds, points }) => ({ seconds, points }),
  );
  requireValid(
    bands.every(({ seconds, points }, i) =>
      natural(seconds) && natural(points) && seconds > 0 && points > 0 &&
      (!i || (seconds > bands[i - 1].seconds && points > bands[i - 1].points))
    ),
  );
  total += bands.at(-1)!.points;
  requireValid(natural(total) && total >= minimum[0]);
  const digest = "sha256:" +
    createHash("sha256").update(
      JSON.stringify([
        "steward-priority-v1",
        tables.map(({ axis, values }) => [axis, [...values]]),
        bands,
        minimum,
      ]),
    ).digest("hex");
  return Object.freeze({
    digest,
    definition: JSON.stringify({
      points: Object.fromEntries(
        tables.map(({ axis, values }) => [axis, Object.fromEntries(values)]),
      ),
      aging: bands,
      minimum,
    }),
    evaluate(input: Readonly<Factors & { ageSeconds: number }>) {
      requireValid(natural(input.ageSeconds));
      let score = 0;
      const parts = {} as Record<keyof Factors, number>;
      for (const { axis, values } of tables) {
        requireValid(Object.hasOwn(input, axis));
        const n = values.get(input[axis]);
        requireValid(n !== undefined);
        parts[axis] = n;
        score += n;
      }
      // Age is a bounded modifier, never evidence of impact on its own.
      const age = score
        ? bands.findLast((b) => b.seconds <= input.ageSeconds)?.points ?? 0
        : 0;
      score += age;
      const level = minimum.findIndex((n) => score >= n);
      return {
        score,
        priority: level === -1 ? 4 : level,
        points: { ...parts, age },
      };
    },
  });
}
