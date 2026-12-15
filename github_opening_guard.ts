import type { DatabaseSync } from "node:sqlite";

// The expiry is a scheduling hint. The immutable subject, request step
// and private decision must survive expiry and later intake revisions.
const outstanding = `
 SELECT issue,revision,phase,json_array(reservation,step,authority,author,
 updatedAt,assigned,record,contentDigest) AS binding
 FROM github_opening_claims WHERE phase IN ('checking','security')
 UNION ALL
 SELECT issue,revision,'manual',json_array(reservation,step)
 FROM github_opening_manual`;
const table = "github_opening_guards";
const marker = "github_opening_manual_reservations";

export function inspectOpeningGuards(db: DatabaseSync) {
  const schema = db.prepare(
    "SELECT name FROM sqlite_schema WHERE name IN (?,?)",
  ).all(table, marker);
  if (!schema.length) return null;
  if (schema.length !== 2) throw Error("Incomplete opening guard schema");
  const result = db.prepare(`WITH live AS (${outstanding})
 SELECT
 (SELECT count(*) FROM live) AS actual,
 count(*) AS expected,
 count(*) FILTER(WHERE phase='checking') AS checking,
 count(*) FILTER(WHERE phase='security') AS restricted,
 count(*) FILTER(WHERE phase='manual') AS manual,
 EXISTS(SELECT * FROM live EXCEPT SELECT issue,revision,phase,binding FROM github_opening_guards)
 OR EXISTS(SELECT issue,revision,phase,binding FROM github_opening_guards EXCEPT SELECT * FROM live)
 OR EXISTS(SELECT 1 FROM github_opening_guards b LEFT JOIN github_intake g ON b.issue=g.issue
 WHERE g.tracked IS NOT 1 OR g.pending IS NOT 1 OR g.revision<b.revision)
 OR EXISTS(SELECT 1 FROM github_opening_manual JOIN github_opening_claims USING(issue)) AS broken
 FROM github_opening_guards`).get()!;
  if (result.broken || result.expected !== result.actual) {
    throw Error("Opening guard mismatch");
  }
  return {
    checking: Number(result.checking),
    restricted: Number(result.restricted),
    manual: Number(result.manual),
  };
}

// Run once under the queue's write transaction. Legacy rows can only
// attest what is present at upgrade time.
export function initializeOpeningGuards(db: DatabaseSync) {
  db.exec(
    `CREATE UNIQUE INDEX github_opening_manual_reservations ON github_opening_manual(reservation);
 CREATE TABLE github_opening_guards(issue INTEGER PRIMARY KEY,revision INTEGER NOT NULL,
 phase TEXT NOT NULL,binding TEXT NOT NULL);
 INSERT INTO github_opening_guards ${outstanding}`,
  );
  inspectOpeningGuards(db);
}

// Called inside the same transaction as the state change. Never infer
// that a missing guard is proof that an outstanding call was not sent.
export function replaceOpeningGuard(
  db: DatabaseSync,
  issue: number,
  change: "create" | "replace" | "clear",
) {
  if (change !== "create") {
    if (
      db.prepare("DELETE FROM github_opening_guards WHERE issue=?").run(issue)
        .changes !== 1
    ) throw Error("Missing opening guard");
  }
  if (change !== "clear") {
    const saved = db.prepare(
      `INSERT INTO github_opening_guards SELECT * FROM (${outstanding}) WHERE issue=?`,
    ).run(issue);
    if (saved.changes !== 1) throw Error("Missing opening state");
  }
}
