import type { DatabaseSync } from "node:sqlite";

const initial = { backlog: 1, aging: 0, answers: 0, openings: 0, formal: 0 };
export type Sweep = keyof typeof initial;
type Position = Readonly<
  { service: Sweep; position: number; revision: number; mode: number }
>;

function valid(service: Sweep, n: number) {
  return Number.isSafeInteger(n) && n >= initial[service] &&
    (service !== "backlog" || n < Number.MAX_SAFE_INTEGER);
}

// A page may be repeated after a crash. Its own durable receipts, not this
// scheduling hint, establish whether an operation was performed.
export class ServiceProgress {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS service_progress(
      service TEXT PRIMARY KEY,position INTEGER NOT NULL,revision INTEGER NOT NULL
    )`);
    const add = db.prepare(
      "INSERT OR IGNORE INTO service_progress VALUES(?,?,0)",
    );
    for (const [name, start] of Object.entries(initial)) add.run(name, start);
  }
  read(service: Sweep): Position | null {
    const row = this.db.prepare(
      `SELECT position,p.revision,m.revision AS mode, s.mode AS state
      FROM service_progress p CROSS JOIN mode_revision m JOIN settings s ON s.id=m.id
      WHERE p.service=? AND m.id=1`,
    ).get(service);
    if (
      !row || !valid(service, Number(row.position)) ||
      !Number.isSafeInteger(row.revision) || Number(row.revision) < 0 ||
      !Number.isSafeInteger(row.mode)
    ) throw Error("Unknown service progress");
    if (row.state !== "running") return null;
    return {
      service,
      position: Number(row.position),
      revision: Number(row.revision),
      mode: Number(row.mode),
    };
  }
  advance(from: Position, next: number | null) {
    const { service, position, revision, mode } = from;
    const to = next ?? initial[service];
    if (!valid(service, to) || (next !== null && next <= position)) {
      throw Error("Invalid sweep progress");
    }
    if (position === to) {
      // No write on idle sweeps, but don't report success for a stale read.
      const latest = this.read(service);
      return latest?.revision === revision && latest.mode === mode &&
        latest.position === position;
    }
    return !!this.db.prepare(
      `UPDATE service_progress SET position=?,revision=revision+1
      WHERE service=? AND position=? AND revision=?
      AND (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?`,
    ).run(to, service, position, revision, mode).changes;
  }
}
