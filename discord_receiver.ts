import { DatabaseSync } from "node:sqlite";

const owners = new WeakSet<DatabaseSync>();

// One controller for the whole intake ledger, including its emergency room.
// Hold SQLite's writer reservation on an otherwise unused sibling file. Never
// retain a write transaction on the inbox itself while waiting for a socket.
export function reserveReceiver(db: DatabaseSync) {
  if (owners.has(db)) return null;
  let guard: DatabaseSync | undefined;
  try {
    const file = db.prepare("PRAGMA database_list").all().find((r) =>
      r.name === "main"
    )?.file;
    if (typeof file !== "string") return null;
    // In-memory fixtures share only their own DB handle.
    if (file) {
      const path = Deno.realPathSync(file) + ".receiver.sqlite";
      guard = new DatabaseSync(path);
      guard.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    }
  } catch {
    guard?.close();
    return null;
  }
  owners.add(db);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    guard?.close();
    owners.delete(db);
  };
}
