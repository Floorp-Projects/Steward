import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseUniqueJson } from "./unique_json.ts";
import { pin } from "./workspace_manager.ts";

export function readRegistration(path: string, expected?: string) {
  const file = Deno.lstatSync(path);
  if (!file.isFile || !file.size || file.size > 8192) {
    throw Error("Invalid registration");
  }
  const bytes = Deno.readFileSync(path);
  if (
    bytes.length !== file.size ||
    (expected !== undefined &&
      "sha256:" + createHash("sha256").update(bytes).digest("hex") !== expected)
  ) throw Error("Registration copy mismatch");
  const input = parseUniqueJson(bytes);
  if (typeof input?.lineage !== "string" || Object.keys(input).length !== 2) {
    throw Error("Invalid registration");
  }
  return pin(input);
}

// Used by the supervisor and by detached snapshot checks. No payloads
// or identifiers leave these read transactions. Even expired frames
// warrant reconciliation; a timeout says nothing about a host operation.
export function channelState(db: DatabaseSync, lineage: string) {
  const ids = db.prepare("SELECT id,lineage FROM channel_identity LIMIT 2")
    .all();
  if (ids.length !== 1 || ids[0].id !== 1 || ids[0].lineage !== lineage) {
    return "mismatch";
  }
  const frame = db.prepare(
    "SELECT slot,id,phase,deadline,length(request),length(response) FROM channel_frame LIMIT 1",
  ).get();
  const modern = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='channel_inventory_hold' COLLATE NOCASE",
  ).get();
  if (modern) {
    const holds = db.prepare(
      "SELECT id,lineage FROM channel_inventory_hold LIMIT 2",
    ).all();
    if (holds.length) {
      return holds.length === 1 && holds[0].id === 1 &&
          holds[0].lineage === lineage
        ? "inventory-held"
        : "mismatch";
    }
  }
  if (frame) return "channel-pending";
  return modern ? "empty" : "legacy";
}

export function validManagerSlot(slot: Record<string, unknown>) {
  if (
    slot.contradiction !== 0 ||
    typeof slot.revision !== "number" ||
    !Number.isSafeInteger(slot.revision) || slot.revision < 0 ||
    (slot.revision > 0 &&
      (slot.observed !== 1 ||
        (slot.phase !== "retiring" && slot.phase !== "retired"))) ||
    (slot.observed !== 0 && slot.observed !== 1) ||
    (slot.revoked !== 0 && slot.revoked !== 1) ||
    (slot.phase === "fenced" && slot.revoked !== 1) ||
    (slot.observed === 0 && slot.phase === "live") ||
    (slot.profile_mismatch !== 0 && slot.profile_mismatch !== 1) ||
    (slot.measurement_pending !== 0 && slot.measurement_pending !== 1) ||
    ((slot.profile_mismatch === 1 || slot.measurement_pending === 1) &&
      slot.observed !== 1) ||
    typeof slot.elapsed !== "number" || !Number.isFinite(slot.elapsed) ||
    slot.elapsed < 0 ||
    (slot.restriction !== null &&
      !["legacy", "network", "resource", "clock"].includes(
        String(slot.restriction),
      )) ||
    (slot.observed !== 1 &&
      (slot.elapsed > 0 ||
        (slot.restriction !== null && slot.restriction !== "legacy"))) ||
    !["creating", "live", "fenced", "retiring", "retired"].includes(
      String(slot.phase),
    )
  ) return false;
  if (slot.phase === "retired") {
    if (
      (slot.outcome !== "exited" && slot.outcome !== "never-started") ||
      slot.observed !== Number(slot.outcome === "exited")
    ) return false;
  } else if (slot.outcome !== null) return false;

  return true;
}
