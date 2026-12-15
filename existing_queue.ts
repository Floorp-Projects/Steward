import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";

// Check the initialized intake schema before invoking normal Queue startup.
// This cannot distinguish the live queue from a copy. The caller selects it.
export function openExistingIntake(path: string) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || file.size === 0) {
    throw Error("Expected initialized intake");
  }
  // Queue can initialize a new database. Never do that from a review command.
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    requireIntakeSchema(check);
  } finally {
    check.close();
  }
  return new Queue(path);
}

export function requireIntakeSchema(check: DatabaseSync) {
  if (check.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw Error("Expected initialized intake");
  }
  check.prepare("SELECT issue,stage,attempt,hold FROM jobs LIMIT 0").all();
  check.prepare("SELECT issue,assigned,received FROM inbox LIMIT 0").all();
  check.prepare("SELECT issue,id FROM deliveries LIMIT 0").all();
  check.prepare("SELECT issue,revision,pending FROM github_intake LIMIT 0")
    .all();
}
