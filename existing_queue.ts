import { inspectOpeningGuards } from "./github_opening_guard.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";

export function installationId(raw: string | undefined) {
  if (
    !raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))
  ) throw Error("Invalid installation ID");
  return Number(raw);
}
export function requireBinding(db: DatabaseSync, id: number) {
  const rows = db.prepare("SELECT repo,installation FROM receiver_identity")
    .all();
  if (
    rows.length !== 1 || rows[0].repo !== REPO || rows[0].installation !== id
  ) throw Error("Receiver identity mismatch");
}

export function configuredInstallation() {
  return installationId(Deno.env.get("STEWARD_INSTALLATION_ID"));
}

// A legacy unbound queue and an installation-specific queue are not interchangeable.
export function checkInstallation(db: DatabaseSync, id: number | undefined) {
  if (id !== undefined) {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw Error("Invalid installation ID");
    }
    requireBinding(db, id);
  } else if (
    db.prepare(
      "SELECT 1 FROM sqlite_master WHERE name='receiver_identity' COLLATE NOCASE",
    ).get()
  ) {
    throw Error("Receiver installation required");
  }
}

// Check the initialized intake schema before invoking normal Queue startup.
// This cannot distinguish the live queue from a copy. The caller selects it.
export function openExistingIntake(path: string, id?: number) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || file.size === 0) {
    throw Error("Expected initialized intake");
  }
  // Queue can initialize a new database. Never do that from a review command.
  const db = new DatabaseSync(path);
  try {
    requireIntakeSchema(db);
    checkInstallation(db, id);
    return new Queue(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export function requireIntakeSchema(check: DatabaseSync) {
  inspectOpeningGuards(check);
  if (check.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw Error("Expected initialized intake");
  }
  check.prepare("SELECT issue,target,event FROM operations LIMIT 0").all();
  check.prepare("SELECT issue,stage,attempt,hold FROM jobs LIMIT 0").all();
  check.prepare("SELECT issue,assigned,received FROM inbox LIMIT 0").all();
  check.prepare("SELECT issue,id FROM deliveries LIMIT 0").all();
  check.prepare("SELECT issue,revision,pending FROM github_intake LIMIT 0")
    .all();
}
