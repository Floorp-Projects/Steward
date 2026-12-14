import { DatabaseSync } from "node:sqlite";
import { compareHours, type Week } from "./hours.ts";

// Both dates are inclusive week starts.
export type WeekRange = { first: string; last: string };
const fields = [
  "investigation",
  "review",
  "rework",
  "supervision",
  "research",
  "release",
] as const;

export class HoursStore {
  private db: DatabaseSync;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS weekly_hours (
      start TEXT PRIMARY KEY NOT NULL, investigation INTEGER NOT NULL,
      review INTEGER NOT NULL, rework INTEGER NOT NULL, supervision INTEGER NOT NULL,
      research INTEGER NOT NULL, release INTEGER NOT NULL)`);
  }
  close() {
    this.db.close();
  }
  append(input: unknown) {
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== fields.length + 1 ||
      !["start", ...fields].every((k) => Object.hasOwn(input, k))
    ) return false;
    const row = input as Week;
    const { start } = row;
    if (
      typeof start !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
      start.startsWith("0000-")
    ) return false;
    const values = fields.map((k) => row[k]);
    if (
      !values.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isSafeInteger(values[0] + values[1] + values[2] + values[3]) ||
      !Number.isSafeInteger(values[4] + values[5])
    ) return false;
    // A single statement rejects normalized invalid dates and overlapping weeks.
    return !!this.db.prepare(`INSERT INTO weekly_hours
      SELECT ?,?,?,?,?,?,? WHERE date(?, '+0 days') = ?
      AND NOT EXISTS (SELECT 1 FROM weekly_hours
        WHERE abs(julianday(start) - julianday(?)) < 7)`)
      .run(start, ...values, start, start, start).changes;
  }
  private range({ first, last }: WeekRange) {
    if (typeof first !== "string" || typeof last !== "string" || first > last) {
      return null;
    }
    const rows = this.db.prepare(
      "SELECT * FROM weekly_hours WHERE start BETWEEN ? AND ? ORDER BY start",
    ).all(first, last);
    return rows[0]?.start === first && rows.at(-1)?.start === last
      ? rows
      : null;
  }
  compare(before: WeekRange, after: WeekRange) {
    const a = this.range(before), b = this.range(after);
    if (!a || !b) return { ok: false, reason: "coverage" } as const;
    return compareHours(a, b);
  }
}
