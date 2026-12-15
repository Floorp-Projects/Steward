import { DatabaseSync } from "node:sqlite";
import { BeforeDispatch } from "./outbox.ts";
import { reserveDispatch } from "./dispatch_claim.ts";

for (const phase of ["busy", "commit-ack-lost", "rollback-unconfirmed", "io"]) {
  Deno.test(
    "配信予約の確定失敗で競合と取消を確認できた場合だけ試行を戻す " + phase,
    () => {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec("CREATE TABLE claims(id INTEGER PRIMARY KEY)");
        const exec = db.exec.bind(db);
        let rollbacks = 0;
        db.exec = (sql) => {
          if (sql === "COMMIT") {
            if (phase === "commit-ack-lost") exec(sql);
            throw Object.assign(Error("synthetic failure"), {
              errcode: phase === "io" ? 10 : 5,
            });
          }
          if (sql === "ROLLBACK") {
            rollbacks++;
            if (phase === "rollback-unconfirmed" && rollbacks === 1) {
              throw Error("rollback unavailable");
            }
          }
          return exec(sql);
        };
        let failure: unknown;
        try {
          reserveDispatch(db, () => {
            db.exec("INSERT INTO claims VALUES(1)");
            return true;
          });
        } catch (error) {
          failure = error;
        }
        if (
          !(failure instanceof Error) ||
          (failure instanceof BeforeDispatch) !== (phase === "busy")
        ) {
          throw Error("Unexpected retry authority");
        }
        const persisted = !!db.prepare("SELECT 1 FROM claims").get();
        if (
          db.isTransaction || persisted !== (phase === "commit-ack-lost") ||
          rollbacks !==
            (phase === "commit-ack-lost"
              ? 0
              : phase === "rollback-unconfirmed"
              ? 2
              : 1)
        ) {
          throw Error("Unexpected reservation outcome");
        }
      } finally {
        db.close();
      }
    },
  );
}
