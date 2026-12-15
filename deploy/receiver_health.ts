import { DatabaseSync } from "node:sqlite";
import { installationId, requireBinding } from "../existing_queue.ts";

export function snapshot(db: DatabaseSync, id: number) {
  db.exec("BEGIN");
  try {
    requireBinding(db, id);
    const row = db.prepare(`SELECT
(SELECT COUNT(*) FROM deliveries) AS deliveries,
(SELECT COUNT(*) FROM deliveries d LEFT JOIN webhook_receipts r ON r.delivery=d.id WHERE r.digest IS NULL OR length(r.digest)<>64 OR r.digest GLOB '*[^0-9a-f]*') AS invalid,
(SELECT COUNT(*) FROM webhook_receipts r LEFT JOIN deliveries d ON r.delivery=d.id WHERE d.id IS NULL) AS orphan,
(SELECT COUNT(*) FROM github_intake WHERE tracked=1 AND pending=1 AND state='open') AS openPending,
(SELECT COUNT(*) FROM github_intake WHERE tracked=1 AND pending=1 AND state='closed') AS closedPending,
(SELECT COUNT(*) FROM jobs) AS jobs,
(SELECT COUNT(*) FROM operations) AS operations`).get()!;
    if (row.invalid || row.orphan) throw Error("Receipt mismatch");
    return row;
  } finally {
    db.exec("ROLLBACK");
  }
}

export async function probe(request: typeof fetch = fetch) {
  for (const path of ["healthz", "readyz"]) {
    const result = await request("http://127.0.0.1:8788/" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    await result.body?.cancel();
    if (result.status !== 204) throw Error(path + " failed");
  }
}

if (import.meta.main) {
  let phase = "http";
  try {
    await probe();
    phase = "ledger";
    const db = new DatabaseSync("steward.sqlite", { readOnly: true });
    try {
      console.log(JSON.stringify(snapshot(db, installationId(Deno.args[0]))));
    } finally {
      db.close();
    }
  } catch {
    console.error("Receiver check failed at " + phase);
    Deno.exitCode = 1;
  }
}
