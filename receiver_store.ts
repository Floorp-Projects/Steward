import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import { requireIntakeSchema } from "./existing_queue.ts";

export function installationId(raw: string | undefined) {
  if (
    !raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))
  ) throw Error("Invalid installation ID");
  return Number(raw);
}
function existing(path: string) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || !file.size) throw Error("Missing receiver database");
  // Use one connection for validation, hot journal recovery and service startup.
  const db = new DatabaseSync(path);
  try {
    requireIntakeSchema(db);
    db.prepare("SELECT issue,target,event FROM operations LIMIT 0").all();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function openReceiver(path: string, id: number) {
  const db = existing(path);
  try {
    const rows = db.prepare("SELECT repo,installation FROM receiver_identity")
      .all();
    if (
      rows.length !== 1 || rows[0].repo !== REPO || rows[0].installation !== id
    ) throw Error("Receiver identity mismatch");
    return new Queue(db);
  } catch (error) {
    db.close();
    throw error;
  }
}
// Explicit offline operation only. An interrupted setup is never resumed
// automatically and an existing binding is never replaced.
export function initializeReceiver(path: string, id: number, adopt = false) {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw Error("Invalid installation ID");
  }
  if (!adopt) {
    Deno.openSync(path, { createNew: true, write: true, mode: 0o600 }).close();
    new Queue(path).close();
  }
  const db = existing(path);
  try {
    db.exec("BEGIN EXCLUSIVE");
    if (
      db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()
    ) throw Error("Invalid intake database");
    db.exec(
      "CREATE TABLE receiver_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),repo TEXT NOT NULL,installation INTEGER NOT NULL CHECK(installation>0))",
    );
    db.prepare("INSERT INTO receiver_identity VALUES(1,?,?)").run(REPO, id);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
if (import.meta.main) {
  try {
    if (Deno.args.length !== 1 || !["new", "adopt"].includes(Deno.args[0])) {
      throw Error("Invalid mode");
    }
    initializeReceiver(
      "steward.sqlite",
      installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
      Deno.args[0] === "adopt",
    );
    console.log("Receiver database prepared");
  } catch {
    console.error(
      "Receiver setup refused. Check installation, mode and database before retrying.",
    );
    Deno.exitCode = 1;
  }
}
