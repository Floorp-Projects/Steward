import { DatabaseSync } from "node:sqlite";
import { Queue } from "../queue.ts";
import { opening } from "./receipt_probe.ts";
Deno.test("Only a unique, still pending signed test opening is exported", () => {
  const db = new DatabaseSync(":memory:");
  const q = new Queue(db);
  const created = "2026-12-15T00:01:00Z";
  try {
    db.exec(`CREATE TABLE receiver_identity(repo TEXT,installation INTEGER);
 INSERT INTO receiver_identity VALUES('Floorp-Projects/Floorp',7);
 INSERT INTO github_intake(issue,revision,action,updatedAt,state,assigned,tracked,pending)
 VALUES(42,1,'opened','2026-12-15T00:01:00Z','open',0,1,1);
 INSERT INTO deliveries VALUES('test',42);`);
    const reject = (id = 7, num = 42, at = created) => {
      try {
        opening(db, id, num, at);
      } catch {
        return;
      }
      throw Error("Unexpected opening");
    };
    reject();
    db.prepare("INSERT INTO webhook_receipts VALUES('test',?)").run(
      "a".repeat(64),
    );
    if (opening(db, 7, 42, created) !== "42") throw Error("Missing issue");
    reject(8);
    reject(7, 43);
    reject(7, 42, "2026-12-15T00:01:01Z");
    for (
      const update of [
        "assigned=1",
        "pending=0",
        "state='closed'",
        "revision=2",
        "tracked=0",
        "action='edited'",
      ]
    ) {
      db.exec("UPDATE github_intake SET " + update);
      reject();
      db.exec(
        "UPDATE github_intake SET assigned=0,pending=1,state='open',revision=1,tracked=1,action='opened'",
      );
    }
    db.exec("INSERT INTO deliveries VALUES('second',42)");
    reject();
    db.exec(
      "DELETE FROM deliveries WHERE id='second';UPDATE settings SET mode='emergency'",
    );
    reject();
  } finally {
    q.close();
  }
});
