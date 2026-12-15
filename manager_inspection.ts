import { DatabaseSync } from "node:sqlite";
import {
  sameProfile,
  storedProfile,
  validGeneration,
} from "./workspace_manager.ts";

import {
  channelState,
  readRegistration,
  validManagerSlot,
} from "./manager_records.ts";

// Manager host only. Inspect a stopped pair without constructing a
// WorkspaceManager, migrating its schema, or contacting the runtime.
function readOnly(path: string) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || !file.size) throw Error("Missing manager ledger");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    if (
      db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()
    ) throw Error("Invalid manager ledger");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function inspectManager(args: readonly string[]) {
  if (args.length !== 3) {
    throw Error("Expected manager, channel and registration");
  }
  const [path, wire, file] = args;
  const binding = readRegistration(file);
  const db = readOnly(path);
  try {
    const ids = db.prepare(
      "SELECT id,lineage,profile,untracked FROM manager_identity LIMIT 2",
    ).all();
    const row = ids[0];
    const profile = storedProfile(row?.profile);
    if (
      ids.length !== 1 || row.id !== 1 || row.lineage !== binding.lineage ||
      !profile || !sameProfile(profile, binding.profile) ||
      (row.untracked !== 0 && row.untracked !== 1)
    ) return "mismatch";
    const channel = readOnly(wire);
    try {
      const state = channelState(channel, binding.lineage);
      if (state === "mismatch" || state === "legacy") return "mismatch";
      if (row.untracked === 1 || state === "inventory-held") {
        return "inventory-held";
      }
      if (state === "channel-pending") return state;
      let pending = false;
      for (
        const slot of db.prepare(
          "SELECT *,retirement_revision AS revision FROM manager_slots",
        ).iterate()
      ) {
        if (
          typeof slot.generation !== "string" ||
          !validGeneration(slot.generation) || !validManagerSlot(slot)
        ) return "mismatch";
        if (slot.phase !== "retired") {
          if (pending) return "mismatch";
          pending = true;
        }
      }
      return pending ? "slot-pending" : "no-pending-record";
    } finally {
      channel.close();
    }
  } finally {
    db.close();
  }
}
if (import.meta.main) {
  try {
    const state = inspectManager(Deno.args);
    console.log(JSON.stringify({ state, releaseAllowed: false }));
    if (state !== "no-pending-record") Deno.exitCode = 2;
  } catch {
    console.error("Manager records unavailable. Keep new work stopped.");
    Deno.exitCode = 1;
  }
}
