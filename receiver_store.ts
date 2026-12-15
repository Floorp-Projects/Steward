import {
  auditDeliveries,
  compareInventory,
  readAuditBatch,
  readInventory,
  requireInventory,
} from "./receiver_audit.ts";
import { snapshotDigest } from "./snapshot_digest.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import {
  installationId,
  requireBinding,
  requireIntakeSchema,
} from "./existing_queue.ts";

export { installationId } from "./existing_queue.ts";
function existing(path: string, readOnly = false) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || !file.size) throw Error("Missing receiver database");
  // Use one connection for validation, hot journal recovery and service startup.
  const db = new DatabaseSync(path, { readOnly });
  try {
    if (readOnly) db.exec("PRAGMA query_only=ON; BEGIN");
    requireIntakeSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function receiverAudit(path: string, id: number, bytes: Uint8Array) {
  const db = existing(path, true);
  try {
    requireBinding(db, id);
    return auditDeliveries(db, id, bytes);
  } finally {
    db.close();
  }
}
export function receiverStatus(path: string, id: number) {
  const db = existing(path, true);
  try {
    requireBinding(db, id);
    const row = db.prepare(`SELECT
   (SELECT count(*) FROM deliveries) AS deliveries,
   (SELECT count(*) FROM github_intake WHERE tracked=1 AND pending=1) AS pending,
   (SELECT count(*) FROM jobs) AS jobs,
   (SELECT count(*) FROM operations) AS operations`).get()!;
    return {
      deliveries: Number(row.deliveries),
      pending: Number(row.pending),
      jobs: Number(row.jobs),
      operations: Number(row.operations),
    };
  } finally {
    db.close();
  }
}
function requireIntegrity(db: DatabaseSync) {
  if (
    db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  ) throw Error("Invalid intake database");
}
export function receiverCheckpoint(
  path: string,
  id: number,
  expected?: string,
  inventory?: Iterable<Uint8Array>,
  reviewed = false,
) {
  if (reviewed && !inventory) throw Error("Missing reviewed inventory");
  if (inventory !== undefined && expected === undefined) {
    throw Error("Missing receiver checkpoint");
  }
  return inspectReceiver(path, id, expected, (db, digest) => {
    if (inventory !== undefined) requireInventory(db, id, inventory, reviewed);
    return digest;
  });
}
export function receiverDifferences(
  path: string,
  id: number,
  expected: string,
  inventory: Iterable<Uint8Array>,
) {
  if (!expected) throw Error("Missing receiver checkpoint");
  return inspectReceiver(
    path,
    id,
    expected,
    (db) => compareInventory(db, id, inventory),
  );
}
function inspectReceiver<T>(
  path: string,
  id: number,
  expected: string | undefined,
  inspect: (db: DatabaseSync, digest: string) => T,
) {
  const digest = snapshotDigest(path);
  if (expected !== undefined && digest !== expected) {
    throw Error("Receiver copy mismatch");
  }
  const db = existing(path, true);
  let result: T;
  try {
    requireBinding(db, id);
    requireIntegrity(db);
    result = inspect(db, digest);
  } finally {
    db.close();
  }
  if (snapshotDigest(path) !== digest) throw Error("Receiver copy changed");
  return result;
}
export function openReceiver(
  path: string,
  id: number,
  expected?: string,
  inventory?: Iterable<Uint8Array>,
  reviewed = false,
) {
  if (reviewed && !inventory) throw Error("Missing reviewed inventory");
  if (expected !== undefined || inventory !== undefined) {
    receiverCheckpoint(path, id, expected, inventory, reviewed);
  }
  const db = existing(path);
  try {
    requireBinding(db, id);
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
    requireIntegrity(db);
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
    if (Deno.args.length === 1 && Deno.args[0] === "audit") {
      const result = receiverAudit(
        "steward.sqlite",
        installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
        readAuditBatch(),
      );
      console.log(JSON.stringify(result));
      if (
        result.idOnly.length || result.missing.length || result.conflict.length
      ) Deno.exitCode = 2;
    } else if (Deno.args.length === 2 && Deno.args[0] === "compare-inventory") {
      const report = receiverDifferences(
        "steward.sqlite",
        installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
        Deno.args[1],
        readInventory(),
      );
      console.log(JSON.stringify(report));
      if (report.conflict || report.senderOnly || report.receiverOnly) {
        Deno.exitCode = 2;
      }
    } else if (
      Deno.args.length === 2 &&
      ["verify-inventory", "verify-reviewed"].includes(Deno.args[0])
    ) {
      receiverCheckpoint(
        "steward.sqlite",
        installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
        Deno.args[1],
        readInventory(),
        Deno.args[0] === "verify-reviewed",
      );
      console.log(
        Deno.args[0] === "verify-reviewed"
          ? "Receiver deliveries and opening holds verified"
          : "Receiver inventory verified",
      );
    } else if (Deno.args.length === 1 && Deno.args[0] === "checkpoint") {
      console.log(
        receiverCheckpoint(
          "steward.sqlite",
          installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
        ),
      );
    } else if (Deno.args.length === 1 && Deno.args[0] === "status") {
      console.log(
        JSON.stringify(
          receiverStatus(
            "steward.sqlite",
            installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
          ),
        ),
      );
    } else {
      if (Deno.args.length !== 1 || !["new", "adopt"].includes(Deno.args[0])) {
        throw Error("Invalid mode");
      }
      initializeReceiver(
        "steward.sqlite",
        installationId(Deno.env.get("STEWARD_INSTALLATION_ID")),
        Deno.args[0] === "adopt",
      );
      console.log("Receiver database prepared");
    }
  } catch {
    console.error(
      "Receiver database check failed. Check installation, mode and database before retrying.",
    );
    Deno.exitCode = 1;
  }
}
