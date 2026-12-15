import type { DatabaseSync } from "node:sqlite";
import { exactFields, parseUniqueJson } from "./unique_json.ts";
import { REPO } from "./queue.ts";

const limit = 256 * 1024;
export function readAuditBatch() {
  const bytes = new Uint8Array(limit + 1);
  let used = 0;
  while (used <= limit) {
    const n = Deno.stdin.readSync(bytes.subarray(used));
    if (n === null) return bytes.subarray(0, used);
    if (!n) break;
    used += n;
  }
  throw Error("Invalid audit input");
}

// Compare only the supplied expected deliveries in one read transaction.
// Never include delivery, issue, hash or body in the report.
export function auditDeliveries(
  db: DatabaseSync,
  id: number,
  bytes: Uint8Array,
) {
  if (bytes.length > limit) throw Error("Oversized audit input");
  const batch: unknown = parseUniqueJson(bytes);
  if (
    !exactFields(batch, ["repo", "installation", "expected"]) ||
    batch.repo !== REPO ||
    batch.installation !== id || !Array.isArray(batch.expected) ||
    !batch.expected.length || batch.expected.length > 1000
  ) {
    throw Error("Invalid audit batch");
  }
  const recorded = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='webhook_receipts'",
  ).get();
  const lookup = db.prepare(
    recorded
      ? `SELECT d.issue,r.digest FROM deliveries d
 LEFT JOIN webhook_receipts r ON r.delivery=d.id WHERE d.id=?`
      : "SELECT issue,NULL AS digest FROM deliveries WHERE id=?",
  );
  const seen = new Set<string>();
  const report = {
    matched: 0,
    idOnly: [] as number[],
    missing: [] as number[],
    conflict: [] as number[],
  };
  for (const [index, row] of batch.expected.entries()) {
    if (
      !exactFields(row, ["delivery", "issue", "digest"]) ||
      typeof row.delivery !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(row.delivery) || seen.has(row.delivery) ||
      typeof row.issue !== "number" || !Number.isSafeInteger(row.issue) ||
      row.issue < 1 ||
      (row.digest !== null &&
        (typeof row.digest !== "string" || !/^[0-9a-f]{64}$/.test(row.digest)))
    ) throw Error("Invalid audit row");
    seen.add(row.delivery);
    const saved = lookup.get(row.delivery);
    if (!saved) report.missing.push(index + 1);
    else if (
      saved.issue !== row.issue ||
      (saved.digest !== null && row.digest !== null &&
        saved.digest !== row.digest)
    ) report.conflict.push(index + 1);
    else if (saved.digest === null || row.digest === null) {
      report.idOnly.push(index + 1);
    } else report.matched++;
  }
  return report;
}
