import type { DatabaseSync } from "node:sqlite";
import type { MonitorRow } from "./ui/monitor_types.ts";

export const pulseMs = 30000;
const staleMs = pulseMs * 2;
const recentMs = 86400000;
export function initializeIntakeObservations(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS intake_observation(
    id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,
    pulse INTEGER NOT NULL,stopped INTEGER, rejected INTEGER, failed INTEGER)`);
}

const mergeErrors =
  `rejected=CASE WHEN ? > coalesce(rejected,-1) THEN ? ELSE rejected END,
  failed=CASE WHEN ? > coalesce(failed,-1) THEN ? ELSE failed END`;

// Start only after the socket has been bound. A late stop or failure from a
// previous listener cannot overwrite a replacement's pulse.
export function observeIntake(
  attempt: (fn: (db: DatabaseSync) => boolean) => boolean | undefined,
  clock = Date.now,
) {
  const owner = crypto.randomUUID();
  let claimed = false, closed = false, draining = false;
  let rejected: number | null = null, failed: number | null = null;
  let reported4 = false, reported5 = false;
  function save(stop = false) {
    if (closed) return;
    const now = clock();
    const saved = attempt((db) => {
      const stopAt = stop ? now : null;
      if (!claimed) {
        // A listener unable to register while holding the socket must
        // never claim it for the first time after releasing the socket.
        if (draining || stop) return false;
        db.prepare(
          `INSERT INTO intake_observation(id,owner,pulse,stopped,rejected,failed)
          VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          owner=excluded.owner,pulse=excluded.pulse,stopped=excluded.stopped,
          ${mergeErrors}`,
        )
          .run(
            owner,
            now,
            stopAt,
            rejected,
            failed,
            rejected,
            rejected,
            failed,
            failed,
          );
        claimed = true;
        return true;
      }
      return !!db.prepare(`UPDATE intake_observation SET pulse=?,stopped=?,
        ${mergeErrors}
        WHERE id=1 AND owner=? AND stopped IS NULL`).run(
        now,
        stopAt,
        rejected,
        rejected,
        failed,
        failed,
        owner,
      ).changes;
    });
    // A late in-flight request may finish after another process has bound
    // the socket. Merge only newer error times, never ownership or liveness.
    if (saved) rejected = failed = null;
    else if (saved === false && (rejected !== null || failed !== null)) {
      if (
        attempt((db) =>
          !!db.prepare(`UPDATE intake_observation SET
        ${mergeErrors}
        WHERE id=1 AND owner<>?`).run(rejected, rejected, failed, failed, owner)
            .changes
        )
      ) {
        rejected = failed = null;
      }
    }
    if (stop) closed = true;
  }
  return {
    drain() {
      draining = true;
    },
    pulse() {
      if (draining || closed) return;
      reported4 = reported5 = false;
      save();
    },
    response(status: number) {
      if (closed || status < 400) return;
      // One immediate attempt per class per period; flush the newest time
      // on the next pulse even if an earlier observation could not be stored.
      if (status >= 500) {
        failed = clock();
        if (reported5) return;
        reported5 = true;
      } else {
        rejected = clock();
        if (reported4) return;
        reported4 = true;
      }
      save();
    },
    stop() {
      save(true);
    },
  };
}

export function intakeReport(db: DatabaseSync, now: number): MonitorRow {
  const key = "githubReceiver";
  try {
    const row = db.prepare(
      "SELECT pulse,stopped,rejected,failed FROM intake_observation WHERE id=1",
    ).get();
    if (!row) return { key, phase: "unobserved" };
    const { pulse, stopped, rejected, failed } = row;
    const instant = (n: unknown): n is number =>
      typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= now;
    if (
      !Number.isSafeInteger(now) || now > 8640000000000000 || !instant(pulse) ||
      (stopped !== null && stopped !== pulse) ||
      (rejected !== null && !instant(rejected)) ||
      (failed !== null && !instant(failed))
    ) return { key, phase: "unknown" };
    const recent = [rejected, failed].some((t) =>
      t !== null && now - t < recentMs
    );
    return {
      key,
      phase: stopped !== null
        ? "stopped"
        : now - pulse > staleMs
        ? "overdue"
        : "scheduled",
      started: pulse,
      lastAt: pulse,
      intervalMs: staleMs,
      stopped,
      result: recent ? "intakeErrors" : "idle",
      rejected,
      failed,
    };
  } catch {
    return { key, phase: "unknown" };
  }
}
