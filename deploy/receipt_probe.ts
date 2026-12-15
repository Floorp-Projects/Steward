import { DatabaseSync } from "node:sqlite";
import { requireBinding } from "../existing_queue.ts";

// An operator names one synthetic GitHub Issue and its independent creation time.
// No issue text, user details, credential or delivery ID crosses into the worker.
export function opening(
  db: DatabaseSync,
  id: number,
  issue: number,
  created: string,
) {
  if (
    !Number.isSafeInteger(issue) || issue <= 0 ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(created) ||
    !Number.isFinite(Date.parse(created))
  ) throw Error("Invalid test issue");
  db.exec("BEGIN");
  try {
    requireBinding(db, id);
    const rows = db.prepare(
      `SELECT g.issue,g.updatedAt FROM github_first_openings g
      JOIN deliveries d ON d.issue=g.issue
      JOIN webhook_receipts r ON r.delivery=d.id
      WHERE g.issue=? AND g.revision=1 AND g.action='opened'
      AND g.state='open' AND g.pending=1 AND g.tracked=1 AND g.assigned=0
      AND g.updatedAt=? AND length(r.digest)=64
      AND (SELECT count(*) FROM deliveries WHERE issue=g.issue)=1
      AND (SELECT mode FROM settings WHERE id=1)='running'
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE issue=g.issue)`,
    ).all(issue, created);
    if (rows.length !== 1) throw Error("No unique pending opening");
    return String(rows[0].issue);
  } finally {
    db.exec("ROLLBACK");
  }
}
if (import.meta.main) {
  const [id, number, created] = Deno.args;
  const db = new DatabaseSync("steward.sqlite", { readOnly: true });
  try {
    console.log(opening(db, Number(id), Number(number), created));
  } finally {
    db.close();
  }
}
