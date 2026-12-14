import { DatabaseSync } from "node:sqlite";
import { compareHours, fields, validWeek, type Week } from "./hours.ts";

// Both dates are inclusive week starts.
export type WeekRange = { first: string; last: string };

export class HoursStore {
  private db: DatabaseSync;
  constructor(path = ":memory:", readOnly = false) {
    this.db = new DatabaseSync(path, { readOnly });
    if (readOnly) return;
    this.db.exec(`CREATE TABLE IF NOT EXISTS weekly_hours (
      start TEXT PRIMARY KEY NOT NULL, investigation INTEGER NOT NULL,
      review INTEGER NOT NULL, rework INTEGER NOT NULL, supervision INTEGER NOT NULL,
      research INTEGER NOT NULL, release INTEGER NOT NULL)`);
  }
  close() {
    this.db.close();
  }
  matches(week: Week) {
    const row = this.db.prepare("SELECT * FROM weekly_hours WHERE start=?").get(
      week.start,
    );
    return !!row && fields.every((key) => row[key] === week[key]);
  }
  append(input: unknown) {
    if (!validWeek(input)) return false;
    const { start } = input, values = fields.map((key) => input[key]);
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
