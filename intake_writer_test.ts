import { DatabaseSync } from "node:sqlite";
import { IntakeWriter } from "./intake_writer.ts";
function check(ok: boolean) {
  if (!ok) throw Error("Unexpected writer state");
}
async function exercise(
  run: (w: IntakeWriter, db: DatabaseSync, peer: DatabaseSync) => Promise<void>,
) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const db = new DatabaseSync(path), peer = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=777; CREATE TABLE receipts(id INTEGER PRIMARY KEY)",
    );
    const w = new IntakeWriter(db);
    await run(w, db, peer);
    check(!w.writing && !db.isTransaction);
    check(db.prepare("PRAGMA busy_timeout").get()?.timeout === 777);
  } finally {
    peer.close();
    db.close();
    Deno.removeSync(path);
  }
}

Deno.test("受付待ち時間には先行要求の待機も含み、期限外の書込みを行わない", () =>
  exercise(async (w, db, peer) => {
    peer.exec("BEGIN EXCLUSIVE");
    let calls = 0;
    const write = () => {
      calls++;
      return true;
    };
    const first = w.record(write, 100), second = w.record(write, 30);
    await new Promise((r) => setTimeout(r, 10));
    check(db.prepare("PRAGMA busy_timeout").get()?.timeout === 777);
    const result = await Promise.allSettled([first, second]);
    check(
      result.every((r) =>
        r.status === "rejected" && r.reason.message === "Intake busy"
      ),
    );
    peer.exec("ROLLBACK");
    check(calls === 0);
    check(await w.record(write));
    check(calls === 1);
  }));

Deno.test("受付の確定時に読取競合が発生しても再実行せず、未確定行を戻す", () =>
  exercise(async (w, db, peer) => {
    peer.exec("BEGIN; SELECT * FROM receipts");
    let calls = 0;
    const write = () => {
      calls++;
      db.exec("INSERT INTO receipts VALUES(1)");
      return true;
    };
    const [r] = await Promise.allSettled([w.record(write)]);
    check(r.status === "rejected" && calls === 1);
    check(!db.isTransaction && !w.writing);
    peer.exec("ROLLBACK");
    check(!db.prepare("SELECT id FROM receipts").get());
    check(await w.record(write));
    check(peer.prepare("SELECT id FROM receipts").get()?.id === 1);
  }));

Deno.test("受付の途中で例外が起きても後続を順に確定し、重複時の結果を変えない", () =>
  exercise(async (w, db) => {
    const order: number[] = [];
    const results = await Promise.allSettled(
      [1, 2, 3].map((n) =>
        w.record(() => {
          order.push(n);
          db.prepare("INSERT OR IGNORE INTO receipts VALUES(?)").run(
            n === 1 ? 1 : 2,
          );
          if (n === 1) throw Error("interrupted");
          return n === 2;
        })
      ),
    );
    check(order.join() === "1,2,3");
    check(
      results[0].status === "rejected" && results[1].status === "fulfilled" &&
        results[1].value && results[2].status === "fulfilled" &&
        !results[2].value,
    );
    check(
      db.prepare("SELECT group_concat(id) ids FROM receipts").get()?.ids ===
        "2",
    );
  }));
