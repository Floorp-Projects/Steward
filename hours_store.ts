import { DatabaseSync } from "node:sqlite";
import { compareHours, fields, validWeek, type Week } from "./hours.ts";

// Both dates are inclusive week starts.
export type WeekRange = { first: string; last: string };

export class HoursLedger {
  protected readonly db: DatabaseSync;
  constructor(source: DatabaseSync | string, readOnly = false) {
    this.db = typeof source === "string"
      ? new DatabaseSync(source, { readOnly })
      : source;
    try {
      if (readOnly) return;
      this.db.exec(`CREATE TABLE IF NOT EXISTS weekly_hours (
      start TEXT PRIMARY KEY NOT NULL, investigation INTEGER NOT NULL,
      review INTEGER NOT NULL, rework INTEGER NOT NULL, supervision INTEGER NOT NULL,
      research INTEGER NOT NULL, release INTEGER NOT NULL)`);
    } catch (error) {
      if (typeof source === "string") this.db.close();
      throw error;
    }
  }
  weeks() {
    const rows: unknown[] = this.db.prepare(
      "SELECT start," + fields.join(",") + " FROM weekly_hours ORDER BY start",
    ).all();
    if (!rows.every(validWeek)) throw Error("Invalid weekly aggregate");
    return rows;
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
export class HoursStore extends HoursLedger {
  constructor(path = ":memory:", readOnly = false) {
    super(path, readOnly);
  }
  close() {
    this.db.close();
  }
}
