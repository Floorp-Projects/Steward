import { DatabaseSync } from "node:sqlite";
import { Queue } from "../queue.ts";
import { probe, snapshot } from "./receiver_health.ts";

Deno.test("Receiver health separates closed work, detects missing, malformed and orphan receipts without modifying state", () => {
  const db = new DatabaseSync(":memory:");
  const q = new Queue(db);
  try {
    db.exec(`CREATE TABLE receiver_identity(repo TEXT,installation INTEGER);
 INSERT INTO receiver_identity VALUES('Floorp-Projects/Floorp',7);
 INSERT INTO github_intake(issue,revision,action,updatedAt,state,assigned,tracked,pending)
 VALUES(42,1,'opened','2026-12-15T00:01:00Z','open',0,1,1),(43,2,'closed','2026-12-15T00:01:10Z','closed',0,1,1);
 INSERT INTO deliveries VALUES('test',42);`);
    const reject = (id = 7) => {
      try {
        snapshot(db, id);
      } catch {
        return;
      }
      throw Error("Expected rejection");
    };
    reject();
    db.prepare("INSERT INTO webhook_receipts VALUES('test',?)").run(
      "x".repeat(64),
    );
    reject();
    db.prepare("UPDATE webhook_receipts SET digest=?").run("a".repeat(64));
    reject(8);
    db.exec("PRAGMA query_only=ON");
    const row = snapshot(db, 7);
    if (
      row.openPending !== 1 || row.closedPending !== 1 || row.deliveries !== 1
    ) throw Error("Invalid counts");
    db.exec(
      "PRAGMA query_only=OFF; PRAGMA foreign_keys=OFF; DELETE FROM deliveries",
    );
    reject();
  } finally {
    q.close();
  }
});
Deno.test("Only both local 204 responses are healthy", async () => {
  for (
    const pair of [[204, 204], [503, 204], [204, 503], [204, 302], [204, 200]]
  ) {
    let count = 0, ok = false;
    try {
      await probe((url, opts) => {
        if (
          opts?.redirect !== "error" || !opts.signal ||
          url !== "http://127.0.0.1:8788/" + (count ? "readyz" : "healthz")
        ) throw Error("Request");
        return Promise.resolve(new Response(null, { status: pair[count++] }));
      });
      ok = true;
    } catch { /* expected downstream failure */ }
    if (
      ok !== pair.every((code) => code === 204) ||
      count !== (pair[0] === 204 ? 2 : 1)
    ) throw Error("Wrong health");
  }
});
