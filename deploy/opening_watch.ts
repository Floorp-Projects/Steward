import { DatabaseSync } from "node:sqlite";
import { installationId, requireBinding } from "../existing_queue.ts";
import { readReviewedIssue } from "../github_reader.ts";
import { opening } from "./receipt_probe.ts";

// This is an intake observation, never authority to start work or publish.
// The receiver database is read-only. The independent ledger stores no issue text.
export async function observe(
  db: DatabaseSync,
  ledger: DatabaseSync,
  installation: number,
  since: string,
  request: typeof fetch,
  signal: AbortSignal,
) {
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(since) ||
    !Number.isFinite(Date.parse(since))
  ) throw Error("Missing activation time");
  requireBinding(db, installation);
  ledger.exec(`CREATE TABLE IF NOT EXISTS observations (
 issue INTEGER PRIMARY KEY, created TEXT NOT NULL, received TEXT NOT NULL,
 digest TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('review','held','superseded')))`);
  const counts = { review: 0, held: 0, failed: 0, superseded: 0 };
  const live = (issue: number, created: string, received: string) => {
    opening(db, installation, issue, created);
    const row = db.prepare(
      "SELECT r.digest FROM deliveries d JOIN webhook_receipts r ON r.delivery=d.id WHERE d.issue=?",
    ).get(issue);
    return row?.digest === received && /^[0-9a-f]{64}$/.test(received);
  };
  const mode = () =>
    db.prepare("SELECT mode FROM settings WHERE id=1").get()?.mode;
  if (mode() !== "running") return counts;
  for (
    const row of ledger.prepare(
      "SELECT * FROM observations WHERE outcome='review'",
    ).all()
  ) {
    let current = false;
    try {
      current = live(
        Number(row.issue),
        String(row.created),
        String(row.received),
      );
    } catch { /* fail closed */ }
    if (!current) {
      ledger.prepare(
        "UPDATE observations SET outcome='superseded' WHERE issue=?",
      ).run(row.issue);
      counts.superseded++;
    }
  }
  // Use the signed opening timestamp, never a backlog entry or edited report.
  const rows = db.prepare(
    `SELECT g.issue, g.updatedAt, r.digest FROM github_first_openings g
 JOIN deliveries d ON d.issue=g.issue JOIN webhook_receipts r ON r.delivery=d.id
 WHERE g.action='opened' AND g.revision=1 AND g.assigned=0 AND g.updatedAt>=?
 ORDER BY g.issue`,
  ).all(since);
  ledger.exec(
    "CREATE TABLE IF NOT EXISTS attempts(issue INTEGER PRIMARY KEY, retry INTEGER NOT NULL)",
  );
  let attempts = 0;
  for (const row of rows) {
    signal.throwIfAborted();
    if (mode() !== "running" || attempts >= 3) break;
    const issue = Number(row.issue),
      created = String(row.updatedAt),
      received = String(row.digest);
    if (ledger.prepare("SELECT 1 FROM observations WHERE issue=?").get(issue)) {
      continue;
    }
    if (
      ledger.prepare("SELECT 1 FROM attempts WHERE issue=? AND retry>?").get(
        issue,
        Date.now(),
      )
    ) continue;
    try {
      attempts++;
      ledger.prepare("INSERT OR REPLACE INTO attempts VALUES(?,?)").run(
        issue,
        Date.now() + 900000,
      );
      if (!live(issue, created, received)) continue;
      const first = await readReviewedIssue(issue, signal, request);
      if (!live(issue, created, received)) continue;
      const second = await readReviewedIssue(issue, signal, request);
      signal.throwIfAborted();
      if (!live(issue, created, received)) continue;
      const outcome = [first, second].every(({ state, contentDigest }) =>
          state.author === "User" && state.state === "open" &&
          !state.assigned && state.updatedAt === created &&
          contentDigest === first.contentDigest
        )
        ? "review"
        : "held";
      const insert = ledger.prepare(
        "INSERT INTO observations VALUES(?,?,?,?,?) ON CONFLICT(issue) DO NOTHING",
      ).run(issue, created, received, first.contentDigest, outcome);
      ledger.prepare("DELETE FROM attempts WHERE issue=?").run(issue);
      if (insert.changes) {
        counts[outcome]++;
      }
    } catch {
      signal.throwIfAborted();
      counts.failed++;
    }
  }
  return counts;
}
if (import.meta.main) {
  try {
    const db = new DatabaseSync("steward.sqlite", { readOnly: true });
    const ledger = new DatabaseSync(
      "/var/lib/steward-opening-watch/observations.sqlite",
    );
    try {
      const counts = await observe(
        db,
        ledger,
        installationId(Deno.args[0]),
        Deno.args[1],
        fetch,
        AbortSignal.timeout(22000),
      );
      console.log(JSON.stringify(counts));
      if (counts.failed) Deno.exitCode = 1;
    } finally {
      ledger.close();
      db.close();
    }
  } catch {
    console.error("Opening observation unavailable");
    Deno.exitCode = 1;
  }
}
