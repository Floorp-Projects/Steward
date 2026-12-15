import { parseUniqueJson } from "./unique_json.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  defaults,
  type Inventory,
  type Limits,
  type OwnerFence,
  type Retirement,
  type StartReceipt,
} from "./worker.ts";

export interface Profile {
  runtime: "runsc";
  rootless: true;
  uid: number;
  gid: number;
  freshWorkspace: true;
  privateHome: true;
  hostMounts: false;
  controlSocket: false;
  serviceCredentials: false;
  network: "none";
  limits: Limits;
}
export interface Binding {
  lineage: string;
  profile: Profile;
}
export type Measurement = {
  generation: string;
  usage: Limits;
  network: boolean;
};
type Unknown = { state: "unknown" };
const unknown = { state: "unknown" } as const;
type Deleted = Extract<Retirement, { state: "retired" }> & {
  workspaceDeleted: true;
  homeDeleted: true;
  limitsReleased: true;
};

// Dedicated manager process only. The runtime enforces the profile before
// spawning, provides actual effective settings, and atomically fences delayed
// creates on retirement. No command, path, credential or environment is an input.
export interface WorkspaceRuntime {
  list(): {
    complete: boolean;
    // Revocation must remain observable even when its reply to the manager
    // was lost. Physical presence does not attest that access is still live.
    workspaces: {
      generation: string;
      profile: Profile;
      accessRevoked: boolean;
    }[];
  } | Unknown;
  create(generation: string, profile: Readonly<Profile>): StartReceipt;
  revokeLostOwner(
    generation: string,
  ): { state: "lost"; generation: string; accessRevoked: true } | Unknown;
  retire(generation: string): Deleted | Unknown;
  measure(
    generation: string,
    nonce: string,
  ): (Measurement & { nonce: string }) | Unknown;
}

export function validGeneration(id: string) {
  return typeof id === "string" && /^[1-9]\d*\/[1-9]\d*$/.test(id) &&
    id.split("/").every((n) => Number.isSafeInteger(Number(n)));
}
const quantities = ["cpu", "memoryMiB", "diskMiB", "seconds"] as const;
export function measured(usage: Limits) {
  return !!usage && Object.keys(usage).length === quantities.length &&
    quantities.every((key) => Number.isFinite(usage[key]) && usage[key] >= 0);
}
export function sameLimits(a: Limits, b: Limits) {
  return measured(a) && quantities.every((key) => a[key] === b[key]);
}
export function validProfile(p: Profile) {
  return !!p && Object.keys(p).length === 11 &&
    p.runtime === "runsc" && p.rootless === true &&
    Number.isSafeInteger(p.uid) && p.uid > 0 &&
    Number.isSafeInteger(p.gid) && p.gid > 0 &&
    p.freshWorkspace === true && p.privateHome === true &&
    p.hostMounts === false && p.controlSocket === false &&
    p.serviceCredentials === false && p.network === "none" &&
    measured(p.limits) &&
    quantities.every((k) => p.limits[k] > 0 && p.limits[k] <= defaults[k]);
}
// Persisted profiles must have a single interpretation during startup,
// manual inspection, and review of a detached copy.
export function storedProfile(value: unknown): Profile | null {
  if (typeof value !== "string") return null;
  try {
    const profile = parseUniqueJson(new TextEncoder().encode(value));
    return validProfile(profile) ? profile : null;
  } catch {
    return null;
  }
}
export function sameProfile(p: Profile, expected: Profile) {
  return validProfile(p) && p.uid === expected.uid && p.gid === expected.gid &&
    sameLimits(p.limits, expected.limits);
}
export function within(usage: Limits, limits: Limits, network: boolean) {
  return network === false && measured(usage) &&
    quantities.every((k) => usage[k] <= limits[k]);
}
export function pin(binding: Binding): Binding {
  const b = structuredClone(binding);
  if (!validProfile(b.profile) || !/^[0-9a-f-]{36}$/.test(b.lineage)) {
    throw Error("Invalid manager binding");
  }
  Object.freeze(b.profile.limits);
  Object.freeze(b.profile);
  return Object.freeze(b);
}

// Use a separate durable database. Initialization is an explicit provisioning
// operation, never a fallback for lost history or an unknown manager identity.
export function initializeManager(db: DatabaseSync, profile: Profile) {
  const binding = pin({ lineage: crypto.randomUUID(), profile });
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE manager_identity(id INTEGER PRIMARY KEY CHECK(id=1),
      lineage TEXT NOT NULL,profile TEXT NOT NULL,
      untracked INTEGER NOT NULL DEFAULT 0 CHECK(untracked IN (0,1)));
      CREATE TABLE manager_slots(
        generation TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(
          phase IN ('creating','live','fenced','retiring','retired')),
        elapsed REAL NOT NULL DEFAULT 0 CHECK(elapsed>=0),
        restriction TEXT CHECK(restriction IN ('network','resource','clock','legacy')),
        measurement_pending INTEGER NOT NULL DEFAULT 0 CHECK(measurement_pending IN (0,1)),
        profile_mismatch INTEGER NOT NULL DEFAULT 0 CHECK(profile_mismatch IN (0,1)),
        observed INTEGER NOT NULL DEFAULT 0,
        retirement_revision INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        contradiction INTEGER NOT NULL DEFAULT 0,
        outcome TEXT CHECK(outcome IN ('exited','never-started')));
      CREATE INDEX manager_conflicts ON manager_slots(contradiction) WHERE contradiction=1;
      CREATE UNIQUE INDEX manager_single_slot ON manager_slots(1) WHERE phase!='retired';`);
    db.prepare("INSERT INTO manager_identity(id,lineage,profile) VALUES(1,?,?)")
      .run(
        binding.lineage,
        JSON.stringify(binding.profile),
      );
    db.exec("COMMIT");
    return binding;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A missing registration cannot be repaired by an empty runtime list.
// Require an affirmative clean identity in the same statement as each grant.
const clearInventory =
  `EXISTS(SELECT 1 FROM manager_identity WHERE id=1 AND untracked=0)
  AND NOT EXISTS(SELECT 1 FROM manager_slots WHERE contradiction=1)`;

export class WorkspaceManager {
  readonly binding: Binding;
  constructor(
    private db: DatabaseSync,
    private runtime: WorkspaceRuntime,
    binding: Binding,
  ) {
    this.binding = pin(binding);
    const record = db.prepare(
      "SELECT lineage,profile FROM manager_identity WHERE id=1",
    ).get();
    const profile = storedProfile(record?.profile);
    if (
      record?.lineage !== this.binding.lineage ||
      !profile || !sameProfile(profile, this.binding.profile)
    ) {
      throw Error("Unexpected manager identity");
    }
    // Recheck after taking the lock: another manager may have just migrated.
    const columns = () =>
      new Set(
        db.prepare("PRAGMA table_info(manager_slots)").all().map((c) =>
          String(c.name)
        ),
      );
    const missing = (names: Set<string>) =>
      !names.has("elapsed") || !names.has("profile_mismatch") ||
      !names.has("measurement_pending");
    const tracksUnknown = () =>
      db.prepare(
        "SELECT 1 FROM pragma_table_info('manager_identity') WHERE name='untracked'",
      ).get();
    const initial = columns();
    if (
      !tracksUnknown() || missing(initial) ||
      !initial.has("retirement_revision")
    ) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!tracksUnknown()) {
          db.exec(
            "ALTER TABLE manager_identity ADD COLUMN untracked INTEGER NOT NULL DEFAULT 0 CHECK(untracked IN (0,1))",
          );
        }
        const previous = columns();
        if (!previous.has("retirement_revision")) {
          db.exec(
            "ALTER TABLE manager_slots ADD COLUMN retirement_revision INTEGER NOT NULL DEFAULT 0",
          );
        }
        if (!previous.has("elapsed")) {
          db.exec(
            `ALTER TABLE manager_slots ADD COLUMN elapsed REAL NOT NULL DEFAULT 0 CHECK(elapsed>=0);
          ALTER TABLE manager_slots ADD COLUMN restriction TEXT CHECK(restriction IN ('network','resource','clock','legacy'));`,
          );
        }
        if (!previous.has("profile_mismatch")) {
          db.exec(
            "ALTER TABLE manager_slots ADD COLUMN profile_mismatch INTEGER NOT NULL DEFAULT 0 CHECK(profile_mismatch IN (0,1))",
          );
        }
        if (!previous.has("measurement_pending")) {
          db.exec(
            "ALTER TABLE manager_slots ADD COLUMN measurement_pending INTEGER NOT NULL DEFAULT 0 CHECK(measurement_pending IN (0,1))",
          );
        }
        // Missing history permits only cleanup. Preserve earlier denial reasons.
        if (missing(previous)) {
          db.exec(
            "UPDATE manager_slots SET restriction='legacy' WHERE phase!='retired' AND restriction IS NULL",
          );
        }
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    }
    if (!columns().has("restriction")) {
      throw Error("Missing resource history");
    }
  }
  private row(id: string) {
    return this.db.prepare("SELECT * FROM manager_slots WHERE generation=?")
      .get(id);
  }
  private observed(
    id: string,
    listed = false,
    revoked = false,
    mismatch = false,
  ) {
    // A workspace seen after deletion invalidates even a previously confirmed
    // exit. Do not accept an old receipt again just because the list clears.
    this.db.prepare(
      `UPDATE manager_slots SET observed=1,
        retirement_revision=retirement_revision+(phase='retiring' AND ?=1),
        revoked=MAX(revoked,?),profile_mismatch=MAX(profile_mismatch,?), contradiction=CASE
        WHEN phase='retired' AND (?=1 OR outcome='never-started') THEN 1
        ELSE contradiction END
        WHERE generation=? AND (observed=0 OR phase IN ('retired','retiring') OR revoked<? OR profile_mismatch<?)`,
    ).run(
      Number(listed),
      Number(revoked),
      Number(mismatch),
      Number(listed),
      id,
      Number(revoked),
      Number(mismatch),
    );
  }
  private unrecordedHold = false;
  hasUntrackedWorkspace() {
    return this.unrecordedHold ||
      this.db.prepare("SELECT untracked FROM manager_identity WHERE id=1")
          .get()?.untracked === 1;
  }
  get inventoryHoldPending() {
    return this.unrecordedHold;
  }
  holdUntracked() {
    // Never store an unverified runtime label or fabricate a slot for it.
    this.unrecordedHold = true;
    this.flushInventoryHold();
    return unknown;
  }
  // A busy writer may outlive the observation. Retry just the durable
  // hold, never the runtime operation that detected it.
  flushInventoryHold() {
    if (!this.unrecordedHold) return;
    if (this.db.isTransaction) {
      throw Error("Inventory hold requires independent commit");
    }
    this.db.prepare(
      "UPDATE manager_identity SET untracked=1 WHERE id=1 AND lineage=? AND untracked=0",
    ).run(this.binding.lineage);
    if (
      !this.db.prepare(
        "SELECT 1 FROM manager_identity WHERE id=1 AND lineage=? AND untracked=1",
      ).get(this.binding.lineage)
    ) {
      throw Error("Inventory hold not recorded");
    }
    this.unrecordedHold = false;
  }
  // Channel dispatch is synchronous. Cover each list separately so an
  // interrupted create/retire still follows its own durable slot protocol.
  private beforeList?: () => () => void;
  withInventoryGuard<T>(begin: () => () => void, dispatch: () => T): T {
    if (this.beforeList) throw Error("Nested inventory guard");
    this.beforeList = begin;
    try {
      return dispatch();
    } finally {
      this.beforeList = undefined;
    }
  }
  private inspect(cleanup = false): Inventory {
    this.flushInventoryHold();
    let finish: (() => void) | undefined;
    try {
      finish = this.beforeList?.();
    } catch {
      // An unguarded listing could lose evidence. A prior side effect
      // (such as create) still needs an explicit unknown receipt.
      return unknown;
    }
    let list: ReturnType<WorkspaceRuntime["list"]>;
    try {
      list = this.runtime.list();
    } catch (error) {
      // No observations returned. A transient provider failure must not
      // become evidence of an extra workspace.
      finish?.();
      throw error;
    }
    const result = this.inspectRuntime(list, cleanup);
    // If classification or persistence threw, leave the independent
    // hold in place. A restart cannot reconstruct a lost observation.
    finish?.();
    return result;
  }
  private inspectRuntime(
    list: ReturnType<WorkspaceRuntime["list"]>,
    cleanup: boolean,
  ): Inventory {
    if (!list || !("workspaces" in list) || !Array.isArray(list.workspaces)) {
      return unknown;
    }
    // Partial and multi-workspace observations never grant permission or
    // establish absence. Positive evidence must still survive a restart.
    if (list.complete !== true || list.workspaces.length > 1) {
      // Only one workspace can be accounted for by each slot. A duplicate
      // may be a repeated observation or an extra instance. A later single
      // listing cannot distinguish them, even after a manager restart.
      const known = new Set<string>();
      for (const item of list.workspaces) {
        if (
          validGeneration(item?.generation) && !known.has(item.generation) &&
          this.row(item.generation)
        ) {
          known.add(item.generation);
        }
      }
      // Record the aggregate hold first: a busy observation of a known slot
      // must not prevent detection of an extra entry later in the list.
      if (known.size !== list.workspaces.length) this.holdUntracked();
      for (const item of list.workspaces) {
        if (known.has(item?.generation)) {
          this.observed(
            item.generation,
            true,
            item.accessRevoked === true,
            !sameProfile(item.profile, this.binding.profile),
          );
        }
      }
      return unknown;
    }
    if (!list.workspaces.length) return { state: "idle" };
    if (!validGeneration(list.workspaces[0]?.generation)) {
      return this.holdUntracked();
    }
    const { generation, profile, accessRevoked } = list.workspaces[0];
    const row = this.row(generation);
    if (!row) return this.holdUntracked();
    const mismatch = !sameProfile(profile, this.binding.profile);
    if (
      !row.observed || row.phase === "retired" || row.phase === "retiring" ||
      accessRevoked === true ||
      mismatch
    ) {
      this.observed(generation, true, accessRevoked === true, mismatch);
    }
    if (!cleanup && (row.phase === "retired" || accessRevoked !== false)) {
      return unknown;
    }
    // A policy mismatch never grants execution. It must still be possible
    // to clean up the exact known generation under an explicit retire request.
    if (!cleanup && mismatch) {
      return { state: "unknown", denial: { generation, reason: "profile" } };
    }
    return { state: "active", generation };
  }
  inventory() {
    const result = this.inspect();
    if (result.state === "idle") {
      // Physical absence alone is not readiness to accept a new claim.
      const pending = this.db.prepare(
        `SELECT 1 WHERE NOT (${clearInventory}) OR EXISTS(SELECT 1 FROM manager_slots WHERE phase!='retired')`,
      ).get();
      return { ...result, ready: !pending };
    }
    if (result.state !== "active") return result;
    const row = this.row(result.generation);
    if (row?.phase !== "live" || row.revoked !== 0) return unknown;
    if (
      this.db.prepare(
        `SELECT 1 WHERE NOT (${clearInventory})`,
      ).get()
    ) return unknown;
    const reason = row.restriction ??
      (row.profile_mismatch !== 0
        ? "profile"
        : row.measurement_pending !== 0
        ? "measurement"
        : null);
    if (reason !== null) {
      if (
        reason !== "network" && reason !== "resource" && reason !== "clock" &&
        reason !== "legacy" && reason !== "profile" && reason !== "measurement"
      ) return unknown;
      return {
        ...unknown,
        denial: { generation: result.generation, reason },
      } as const;
    }
    return { ...result, fenced: false };
  }
  start(generation: string, current: () => boolean = () => true): StartReceipt {
    if (!validGeneration(generation) || !current()) return unknown;
    const before = this.inventory();
    if (before.state !== "idle" || !before.ready) {
      return unknown;
    }
    // Commit intent before the host call, without holding a DB lock across it.
    if (
      !this.db.prepare(
        `INSERT OR IGNORE INTO manager_slots(generation,phase)
         SELECT ?,'creating' WHERE ${clearInventory}`,
      ).run(generation).changes
    ) return unknown;
    // A slow inventory or writer can outlive the original supervisor.
    // Retain the intent until retirement fences even a never-started slot.
    if (
      !current() ||
      !this.db.prepare(
        `SELECT 1 FROM manager_slots WHERE generation=? AND phase='creating' AND ${clearInventory}`,
      ).get(generation)
    ) return unknown;
    const receipt = this.runtime.create(generation, this.binding.profile);
    if (receipt.state !== "started" || receipt.generation !== generation) {
      return unknown;
    }
    this.observed(generation, true);
    if (!current()) return unknown;
    const actual = this.inspect();
    if (
      actual.state !== "active" || actual.generation !== generation ||
      !current()
    ) return unknown;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const live = this.db.prepare(
        `UPDATE manager_slots SET phase='live' WHERE generation=? AND phase='creating' AND revoked=0 AND profile_mismatch=0 AND ${clearInventory}`,
      ).run(generation).changes;
      if (!live || !current()) {
        this.db.exec("ROLLBACK");
        return unknown;
      }
      this.db.exec("COMMIT");
      return { state: "started", generation };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  // A physical observation authorizes cleanup only. Never use it as proof
  // that the owner is still allowed to execute or that the slot is free.
  cleanupInventory(generation: string): Inventory {
    if (!validGeneration(generation)) return unknown;
    const pending = this.db.prepare(
      "SELECT generation FROM manager_slots WHERE phase!='retired'",
    ).get();
    if (pending && pending.generation !== generation) return unknown;
    const inventory = this.inspect(true);
    if (
      !pending && !this.row(generation) &&
      !this.db.prepare(
        "SELECT 1 FROM manager_identity WHERE id=1 AND untracked=0",
      ).get()
    ) return unknown;
    return inventory.state === "active" && inventory.generation !== generation
      ? unknown
      : inventory;
  }
  fenceOrphan(generation: string): OwnerFence {
    if (this.cleanupInventory(generation).state === "unknown") return unknown;
    const row = this.row(generation);
    if (row?.phase === "retired" || row?.phase === "retiring") return unknown;
    if (row?.phase !== "fenced") {
      const proof = this.runtime.revokeLostOwner(generation);
      if (
        proof.state !== "lost" || proof.generation !== generation ||
        proof.accessRevoked !== true
      ) return unknown;
      this.db.prepare(
        `INSERT OR IGNORE INTO manager_slots(generation,phase,revoked) VALUES(?,'fenced',1)
          ON CONFLICT(generation) DO UPDATE SET phase='fenced',revoked=1
          WHERE phase IN ('creating','live')`,
      ).run(generation);
    }
    return this.row(generation)?.phase === "fenced"
      ? { state: "fenced", generation }
      : unknown;
  }
  retire(generation: string): Retirement {
    if (this.cleanupInventory(generation).state === "unknown") return unknown;
    // Also cover a lost request before create reached this manager. An empty
    // inventory is insufficient. The host must prove and fence non-creation.
    this.db.prepare(
      `INSERT OR IGNORE INTO manager_slots(generation,phase) VALUES(?,'retiring')
       ON CONFLICT(generation) DO UPDATE SET phase='retiring'
       WHERE phase!='retired' OR contradiction=1`,
    ).run(generation);
    const row = this.row(generation);
    if (!row) return unknown;
    if (row.phase !== "retired") {
      // list() may reuse the runtime's response buffer.
      const proof = { ...this.runtime.retire(generation) };
      if (proof.state !== "retired" || proof.generation !== generation) {
        return unknown;
      }
      if (proof.outcome === "exited") this.observed(generation);
      if (
        (proof.outcome !== "exited" && proof.outcome !== "never-started") ||
        proof.startFenced !== true || proof.resourcesDeleted !== true ||
        proof.workspaceDeleted !== true || proof.homeDeleted !== true ||
        proof.limitsReleased !== true || this.inspect().state !== "idle"
      ) return unknown;
      // A peer may have seen a new start or listing while we waited for
      // deletion or for the final empty inventory. Require fresh proof.
      this.db.prepare(
        `UPDATE manager_slots SET phase='retired',outcome=?,contradiction=0 WHERE generation=?
         AND phase='retiring' AND retirement_revision=? AND (observed=0 OR ?='exited')`,
      ).run(proof.outcome, generation, row.retirement_revision, proof.outcome);
    }
    const saved = this.row(generation);
    if (
      !saved || saved.phase !== "retired" || saved.contradiction !== 0 ||
      (saved.outcome !== "exited" &&
        (saved.outcome !== "never-started" || saved.observed !== 0))
    ) return unknown;
    return {
      state: "retired",
      generation,
      outcome: saved.outcome,
      startFenced: true,
      resourcesDeleted: true,
    };
  }
  sample(
    generation: string,
    nonce: string,
    current: () => boolean = () => true,
  ): Measurement | null {
    if (!validGeneration(generation)) return null;
    // A crash or an invalid response cannot leave the previous successful
    // reading in force. Reserve before measuring without holding a write lock.
    if (
      !current() ||
      !this.db.prepare(`UPDATE manager_slots SET measurement_pending=1
      WHERE generation=? AND phase='live' AND measurement_pending=0 AND revoked=0
      AND restriction IS NULL AND profile_mismatch=0
      AND ${clearInventory}`).run(
        generation,
      ).changes
    ) return null;
    if (!current()) return null;
    const actual = this.inspect();
    if (
      actual.state !== "active" || actual.generation !== generation ||
      !current()
    ) return null;
    const result = this.runtime.measure(generation, nonce);
    if (
      !result || !("nonce" in result) || result.nonce !== nonce ||
      result.generation !== generation
    ) return null;
    // A runtime can reuse its measurement buffer during the next list().
    const network = result.network, usage = { ...result.usage };
    if (typeof network !== "boolean" || !measured(usage)) return null;
    // Commit the first adverse reading before replying. A lost response or
    // a later low reading cannot rehabilitate this generation.
    const violation = network
      ? "network"
      : within(usage, this.binding.profile.limits, false)
      ? null
      : "resource";
    if (!violation) {
      if (!current()) return null;
      const after = this.inspect();
      if (
        after.state !== "active" || after.generation !== generation ||
        !current()
      ) return null;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const recorded = this.db.prepare(
        `UPDATE manager_slots SET measurement_pending=0,
      restriction=CASE WHEN elapsed>? THEN 'clock' ELSE ? END,
      elapsed=MAX(elapsed,?)
      WHERE generation=? AND phase='live' AND revoked=0 AND restriction IS NULL AND profile_mismatch=0 AND measurement_pending=1
      AND ${clearInventory}
      RETURNING restriction`,
      ).get(
        usage.seconds,
        violation,
        usage.seconds,
        generation,
      );
      // Waiting for a writer can consume the remaining response budget.
      // Preserve adverse evidence even if the recipient has already left.
      if (recorded && recorded.restriction === null && !current()) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db.exec("COMMIT");
      if (!recorded || recorded.restriction === "clock") return null;
      return { generation, usage, network };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
