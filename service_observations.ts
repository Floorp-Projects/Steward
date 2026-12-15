import {
  initializeIntakeObservations,
  intakeReport,
  observeIntake,
} from "./intake_observations.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  type GatewayResult,
  gatewayResults,
  type MonitorKey,
  monitorKeys,
  type MonitorResult as Result,
  monitorResults,
  type MonitorRow,
} from "./ui/monitor_types.ts";
export type SweepResult = Exclude<
  Result,
  "suspended" | "intakeErrors" | "workspaceUntracked" | GatewayResult
>;
type Cycle = Readonly<{ key: MonitorKey; id: string }>;
function validResult(key: MonitorKey, result: Result) {
  if (!monitorResults.includes(result) || result === "intakeErrors") {
    return false;
  }
  if (result === "workspaceUntracked") return key === "worker";
  if (result === "unavailable") return true;
  if (key === "discordGateway" || result.startsWith("gateway")) {
    return key === "discordGateway" &&
      gatewayResults.includes(result as GatewayResult);
  }
  if (key === "discordPosts") {
    return result === "idle" || result === "dispatching" ||
      result === "lookupOnly";
  }
  if (result === "dispatching" || result === "lookupOnly") return false;
  return (key === "archive") === result.startsWith("capacity");
}
const instant = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 &&
  n <= 8640000000000000;

// Telemetry must yield immediately to a queue writer. Only this synchronous
// statement uses the temporary connection-local lock policy.
export function tryObservation<T>(db: DatabaseSync, fn: () => T) {
  try {
    if (db.isTransaction) return;
    const previous = Number(
      db.prepare("PRAGMA busy_timeout").get()?.timeout,
    );
    if (!Number.isSafeInteger(previous) || previous < 0) return;
    db.exec("PRAGMA busy_timeout=0");
    try {
      return fn();
    } finally {
      db.exec("PRAGMA busy_timeout=" + previous);
    }
  } catch {
    return;
  }
}

// One bounded observation per loop, independent of delivery and cursor truth.
// The most recent start owns the row. A late result or shutdown in another
// process cannot finalize it. No actor, case, exception or provider payload.
export class ServiceObservations {
  constructor(private db: DatabaseSync, initialize = true) {
    if (!initialize) return;
    initializeIntakeObservations(db);
    db.exec(`CREATE TABLE IF NOT EXISTS service_observations(
      service TEXT PRIMARY KEY,cycle TEXT NOT NULL,interval_ms INTEGER NOT NULL,
      started INTEGER NOT NULL,finished INTEGER,stopped INTEGER,
      last_result TEXT,last_at INTEGER)`);
  }
  receiver(clock = Date.now) {
    return observeIntake(
      (fn) => tryObservation(this.db, () => fn(this.db)),
      clock,
    );
  }
  watch(key: MonitorKey, intervalMs: number) {
    let last: Cycle | undefined;
    return {
      start: () => {
        const cycle = tryObservation(
          this.db,
          () => this.begin(key, intervalMs),
        );
        if (cycle) last = cycle;
        return (result: Result) => {
          return !!cycle &&
            tryObservation(this.db, () => this.finish(cycle, result)) === true;
        };
      },
      stop: () => {
        const cycle = last;
        if (cycle) tryObservation(this.db, () => this.stop(cycle));
      },
    };
  }
  begin(key: MonitorKey, intervalMs: number, now = Date.now()): Cycle {
    if (
      key === "githubReceiver" || !monitorKeys.includes(key) || !instant(now) ||
      !Number.isInteger(intervalMs) ||
      intervalMs < 1 || intervalMs > 2147483647
    ) throw Error("Invalid service observation");
    const id = crypto.randomUUID();
    this.db.prepare(
      `INSERT INTO service_observations(service,cycle,interval_ms,started)
      VALUES(?,?,?,?) ON CONFLICT(service) DO UPDATE SET
      cycle=excluded.cycle,interval_ms=excluded.interval_ms,started=excluded.started,
      finished=NULL,stopped=NULL`,
    ).run(key, id, intervalMs, now);
    return { key, id };
  }
  finish(cycle: Cycle, result: Result, now = Date.now()) {
    if (!validResult(cycle.key, result) || !instant(now)) {
      throw Error("Invalid service result");
    }
    return !!this.db.prepare(`UPDATE service_observations SET
      finished=?,last_at=?,last_result=? WHERE service=? AND cycle=? AND finished IS NULL AND stopped IS NULL`)
      .run(now, now, result, cycle.key, cycle.id).changes;
  }
  stop(cycle: Cycle, now = Date.now()) {
    if (!instant(now)) throw Error("Invalid shutdown time");
    return !!this.db.prepare(`UPDATE service_observations SET stopped=?
      WHERE service=? AND cycle=? AND stopped IS NULL`).run(
      now,
      cycle.key,
      cycle.id,
    ).changes;
  }
  report(now = Date.now()): MonitorRow[] | null {
    try {
      const rows = this.db.prepare(
        `SELECT service,interval_ms,started,finished,stopped,last_result,last_at
        FROM service_observations`,
      ).all();
      return monitorKeys.map((key) => {
        if (key === "githubReceiver") return intakeReport(this.db, now);
        const r = rows.find((row) => row.service === key);
        if (!r) return { key, phase: "unobserved" as const };
        const {
          started,
          finished,
          stopped,
          last_at: last,
          interval_ms: interval,
          last_result: result,
        } = r;
        if (
          !instant(now) || !instant(started) || started > now ||
          !instant(interval) || interval < 1 || interval > 2147483647 ||
          (last === null ? result !== null : !instant(last) || last > now ||
            !validResult(key, result as Result)) ||
          (finished !== null
            ? !instant(finished) || finished < started || finished !== last
            : last !== null && Number(last) > started) ||
          (stopped !== null &&
            (!instant(stopped) || stopped > now ||
              stopped < Number(finished ?? started)))
        ) return { key, phase: "unknown" as const };
        // Advisory only. No inference of failure, retry or ownership change.
        const prolonged = now - started > Math.max(300000, 3 * interval);
        const phase = stopped !== null
          ? "stopped" as const
          : finished === null
          ? prolonged ? "prolonged" as const : "unfinished" as const
          : now > Number(finished) + interval
          ? "overdue" as const
          : "scheduled" as const;
        return {
          key,
          phase,
          started,
          stopped: stopped as number | null,
          intervalMs: interval,
          lastAt: last as number | null,
          result: result as Result | null,
        };
      });
    } catch {
      return null;
    }
  }
}
