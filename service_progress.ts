import type { DatabaseSync } from "node:sqlite";

const initial = {
  backlog: 1,
  aging: 0,
  answers: 0,
  transitions: 0,
  reassessments: 0,
  discordThreads: 0,
  openings: 0,
  formal: 0,
};
export type Sweep = keyof typeof initial;
type Position = Readonly<
  {
    service: Sweep;
    position: number;
    revision: number;
    mode: number;
    through: number | null;
  }
>;

// Local scans use monotonically ordered Issue or comment IDs. A remote
// page number or an external review record has no equivalent local bound.
function upper(service: Sweep) {
  switch (service) {
    case "aging":
    case "formal":
    case "discordThreads":
      return "SELECT max(issue) FROM jobs";
    case "transitions":
    case "openings":
      return "SELECT max(issue) FROM github_intake";
    case "answers":
      return "SELECT max(comment) FROM github_answers";
    default:
      return null;
  }
}

function valid(service: Sweep, n: number) {
  return Number.isSafeInteger(n) && n >= initial[service] &&
    (service !== "backlog" || n < Number.MAX_SAFE_INTEGER);
}

function saved(
  service: Sweep,
  position: unknown,
  revision: unknown,
  through: unknown,
) {
  if (
    typeof position !== "number" || !valid(service, position) ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (through !== null && (!upper(service) || position === initial[service] ||
      typeof through !== "number" || !Number.isSafeInteger(through) ||
      through < position)) ||
    (revision === 0 && position !== initial[service])
  ) throw Error("Invalid saved sweep");
  return { position, revision, through };
}

// Detached copies only. Do not construct a writable ledger or report case
// and comment identifiers. Missing legacy state cannot attest a sweep.
export function inspectProgress(db: DatabaseSync) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_progress'",
    ).get()
  ) return null;
  const expected = new Set(Object.keys(initial));
  let inProgress = 0;
  for (
    const row of db.prepare(
      "SELECT * FROM service_progress",
    ).all()
  ) {
    const service = row.service as Sweep;
    if (!expected.delete(service)) throw Error("Unknown service");
    if (
      saved(service, row.position, row.revision, row.through ?? null)
        .position !== initial[service]
    ) inProgress++;
  }
  if (expected.size) throw Error("Incomplete saved sweeps");
  return inProgress;
}

// A page may be repeated after a crash. Its own durable receipts, not this
// scheduling hint, establish whether an operation was performed.
export class ServiceProgress {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS service_progress(
      service TEXT PRIMARY KEY,position INTEGER NOT NULL,revision INTEGER NOT NULL,through INTEGER
    )`);
    // The queue serializes this upgrade. Continue an older partial pass
    // from its saved page and fix its boundary on the next successful save.
    if (
      !db.prepare("PRAGMA table_info(service_progress)").all().some((r) =>
        r.name === "through"
      )
    ) {
      db.exec("ALTER TABLE service_progress ADD COLUMN through INTEGER");
    }
    const add = db.prepare(
      "INSERT OR IGNORE INTO service_progress(service,position,revision) VALUES(?,?,0)",
    );
    for (const [name, start] of Object.entries(initial)) add.run(name, start);
  }
  read(service: Sweep): Position | null {
    const row = this.db.prepare(
      `SELECT position,p.revision,p.through,m.revision AS mode, s.mode AS state
      FROM service_progress p CROSS JOIN mode_revision m JOIN settings s ON s.id=m.id
      WHERE p.service=? AND m.id=1`,
    ).get(service);
    if (!row || !Number.isSafeInteger(row.mode)) {
      throw Error("Unknown service progress");
    }
    if (row.state !== "running") return null;
    return {
      service,
      ...saved(service, row.position, row.revision, row.through),
      mode: Number(row.mode),
    };
  }
  page(service: Sweep) {
    const from = this.read(service);
    if (!from || from.through !== from.position) return from;
    // Keep the existing empty-page observation when the tail hasn't moved.
    // In particular, a second transition at the same issue must wait for
    // the next pass. Only a growing tail can prevent that normal wrap.
    const bound = upper(service);
    if (
      !bound ||
      !this.db.prepare("SELECT 1 WHERE (" + bound + ")>?").get(from.through)
    ) return from;
    if (!this.advance(from, null)) return null;
    const start = this.read(service);
    return start && start.mode === from.mode &&
        start.revision === from.revision + 1
      ? start
      : null;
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
    const bound = upper(service);
    // If the old tail disappeared, the last page may cross it. Mark that
    // page complete without extending the pass to the new tail.
    const end = bound && next !== null
      ? "max(?1,coalesce(through,(" + bound + "),?1))"
      : "NULL";
    return !!this.db.prepare(
      `UPDATE service_progress SET position=?1,revision=revision+1,through=${end}
      WHERE service=? AND position=? AND revision=? AND through IS ?
      AND (SELECT mode FROM settings)='running'
      AND (SELECT revision FROM mode_revision WHERE id=1)=?`,
    ).run(to, service, position, revision, from.through, mode).changes;
  }
}
