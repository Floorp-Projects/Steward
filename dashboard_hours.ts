import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { fields, type Week } from "./hours.ts";
import { HoursLedger } from "./hours_store.ts";

export function hoursIntent(week: Week) {
  return {
    action: "hours",
    digest: createHash("sha256").update(
      JSON.stringify([week.start, ...fields.map((k) => week[k])]),
    ).digest("hex"),
  };
}

const invalid = () => {
  throw Error("Unconfirmed weekly ledger");
};

// Only the dashboard records command receipts. The standalone CLI ledger
// has no operators, audit records or dashboard commands.
export class DashboardHours extends HoursLedger {
  constructor(db: DatabaseSync, readOnly = false) {
    super(db, readOnly);
    if (!readOnly) {
      db.exec(
        `CREATE INDEX IF NOT EXISTS hours_approved ON dashboard_commands(actor)
 WHERE action='hours' AND reason='applied';
 CREATE INDEX IF NOT EXISTS hours_audited ON audit(actor) WHERE action='hours' AND allowed=1;`,
      );
    }
  }
  // The caller holds a single transaction for all reads. Several operators
  // may have confirmed exactly the same immutable week.
  verifiedWeeks() {
    const weeks = this.weeks();
    const digests = new Set<string>();
    let end = 0;
    for (const week of weeks) {
      const start = Date.parse(week.start);
      if (digests.size > 0 && start < end) invalid();
      end = start + 7 * 86400000;
      digests.add(hoursIntent(week).digest);
    }
    const matched = new Set<string>();
    const counts = new Map<string, number>();
    for (
      const { actor, intent } of this.db.prepare(
        "SELECT actor,intent FROM dashboard_commands WHERE action='hours' AND reason='applied'",
      ).iterate()
    ) {
      if (
        typeof intent !== "string" || typeof actor !== "string" || !actor.trim()
      ) return invalid();
      const parsed = JSON.parse(intent);
      const digest = parsed?.[0]?.digest, revision = parsed?.[1];
      if (
        !digests.has(digest) || !Number.isSafeInteger(revision) ||
        revision < 0 ||
        intent !== JSON.stringify([{ action: "hours", digest }, revision])
      ) invalid();
      matched.add(digest);
      counts.set(actor, (counts.get(actor) ?? 0) + 1);
    }
    for (
      const { actor, reason } of this.db.prepare(
        "SELECT actor,reason FROM audit WHERE action='hours' AND allowed=1",
      ).iterate()
    ) {
      if (typeof actor !== "string" || reason !== "applied") return invalid();
      const n = counts.get(actor);
      if (!n) return invalid();
      if (n === 1) counts.delete(actor);
      else counts.set(actor, n - 1);
    }
    if (counts.size || matched.size !== weeks.length) invalid();
    return weeks;
  }
}

export function inspectHours(db: DatabaseSync) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='weekly_hours'",
    ).get()
  ) {
    if (
      db.prepare(
        "SELECT 1 FROM dashboard_commands WHERE action='hours' AND reason='applied' LIMIT 1",
      ).get() ||
      db.prepare(
        "SELECT 1 FROM audit WHERE action='hours' AND allowed=1 LIMIT 1",
      ).get()
    ) invalid();
    return null;
  }
  return new DashboardHours(db, true).verifiedWeeks().length;
}
