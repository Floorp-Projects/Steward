import { contention } from "./sqlite_contention.ts";
import type { DatabaseSync } from "node:sqlite";
import { type Exchange, managementHandler } from "./managed_sandbox.ts";
import {
  type Binding,
  pin,
  type WorkspaceManager,
} from "./workspace_manager.ts";

// Private local transport for one supervisor and its dedicated manager.
// Both must be trusted by the OS. No workspace, web server or service adapter
// may open this file. Only a pending inventory hold can outlive a frame.
// No workspace labels, manager slots or queue data are copied here.
export function initializeChannel(db: DatabaseSync, binding: Binding) {
  const { lineage } = pin(binding);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      throw Error("Channel requires an empty database");
    }
    db.exec(
      `CREATE TABLE channel_identity(id INTEGER PRIMARY KEY CHECK(id=1),lineage TEXT NOT NULL);
 CREATE TABLE channel_frame(
 slot INTEGER PRIMARY KEY CHECK(slot=1),id TEXT NOT NULL,deadline INTEGER NOT NULL,
 request BLOB NOT NULL CHECK(length(request) BETWEEN 1 AND 8192),
 phase TEXT NOT NULL CHECK(phase IN ('waiting','claimed','answered')),
 response BLOB CHECK(length(response)<=8192));`,
    );
    db.prepare("INSERT INTO channel_identity VALUES(1,?)").run(lineage);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Keep the registration check in the same statement as each frame
// transition. The supervisor and manager have independent connections.
const registered =
  "EXISTS(SELECT 1 FROM channel_identity WHERE id=1 AND lineage=?)";

function attach(db: DatabaseSync, binding: Binding) {
  const { lineage } = pin(binding);
  // The first identity read can race the supervisor's initial submission.
  db.exec("PRAGMA busy_timeout=10");
  if (
    db.prepare("SELECT lineage FROM channel_identity WHERE id=1").get()
      ?.lineage !== lineage
  ) throw Error("Unexpected channel identity");
}

// Synchronous Exchange must run in the supervisor process only, never on the
// manager's event loop. The caller's wait has an independent monotonic limit.
export function channelExchange(
  db: DatabaseSync,
  binding: Binding,
  waitMs = 5000,
): Exchange {
  if (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > 5000) {
    throw Error("Invalid channel deadline");
  }
  attach(db, binding);
  const { lineage } = binding;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const submit = db.prepare(
    `INSERT INTO channel_frame SELECT 1,?,?,?,'waiting',NULL WHERE ${registered}
 ON CONFLICT(slot) DO UPDATE SET id=excluded.id,deadline=excluded.deadline,request=excluded.request,
 phase='waiting',response=NULL WHERE channel_frame.deadline<=?`,
  );
  const read = db.prepare(
    `SELECT phase,response FROM channel_frame WHERE slot=1 AND id=? AND ${registered}`,
  );
  const discard = db.prepare(
    `DELETE FROM channel_frame WHERE slot=1 AND id=? AND ${registered}`,
  );
  return (frame, deadline) => {
    const start = Date.now(), end = Math.min(deadline, start + waitMs);
    if (
      !Number.isSafeInteger(deadline) || deadline - start > 5000 ||
      end <= start || !frame.length || frame.length > 8192
    ) return;
    const budget = performance.now() + (end - start), id = crypto.randomUUID();
    try {
      if (!submit.run(id, end, frame, lineage, start).changes) return;
      for (;;) {
        const remaining = Math.min(
          budget - performance.now(),
          end - Date.now(),
        );
        if (remaining <= 0) return;
        // A busy response read says nothing about whether the host acted.
        // Retry only the same SELECT within the original two deadlines.
        let row;
        try {
          row = read.get(id, lineage);
        } catch (error) {
          if (!contention(error)) return;
          Atomics.wait(pause, 0, 0, Math.min(5, remaining));
          continue;
        }
        if (!row) return;
        if (row.phase === "answered") {
          if (
            performance.now() < budget && Date.now() < end &&
            row.response instanceof Uint8Array && row.response.length
          ) return row.response;
          return;
        }
        Atomics.wait(pause, 0, 0, Math.min(5, remaining));
      }
    } catch {
      return;
    } finally {
      try {
        discard.run(id, lineage);
      } catch { /* Expired frames are replaceable. */ }
    }
  };
}

// This marker is independent of any individual request or reply. Never
// report an uncommitted marker or write one to a different manager's channel.
function saveChannelHold(db: DatabaseSync, lineage: string) {
  if (db.isTransaction) {
    throw Error("Inventory hold requires independent commit");
  }
  db.prepare(`INSERT OR IGNORE INTO channel_inventory_hold(id,lineage)
    SELECT id,lineage FROM channel_identity WHERE id=1 AND lineage=?`).run(
    lineage,
  );
  if (
    !db.prepare(`SELECT 1 FROM channel_inventory_hold h
    JOIN channel_identity c USING(id,lineage) WHERE h.id=1 AND h.lineage=?`)
      .get(lineage)
  ) {
    throw Error("Inventory hold not saved");
  }
}

// Claim before calling the runtime. A crash after claim is never replayed.
// The next supervisor pass must use inventory/cleanup and the manager ledger.
export function channelReceiver(
  db: DatabaseSync,
  manager: WorkspaceManager,
  clock = Date.now,
) {
  attach(db, manager.binding);
  const lineage = manager.binding.lineage;
  // Separate from the disposable request slot. Existing channel databases
  // gain this table on first attachment, without changing any pending frame.
  db.exec(
    "CREATE TABLE IF NOT EXISTS channel_inventory_hold(id INTEGER PRIMARY KEY CHECK(id=1),lineage TEXT NOT NULL)",
  );
  const identity = db.prepare(`SELECT 1 WHERE ${registered}`);
  const held = db.prepare(
    "SELECT lineage FROM channel_inventory_hold WHERE id=1",
  );
  const ackHold = db.prepare(
    `DELETE FROM channel_inventory_hold WHERE id=1 AND lineage=? AND ${registered}`,
  );
  let restore = true;
  // Arm before reading the runtime. The supervisor can discard or replace
  // the frame at any time, so the marker must outlive the request slot.
  const arm = db.prepare(`INSERT INTO channel_inventory_hold(id,lineage)
    SELECT id,lineage FROM channel_identity WHERE id=1 AND lineage=?`);
  // Only this live handler knows a listing finished without losing
  // observations. A new process treats every remaining marker as a hold.
  let completed = false;
  const clearCompleted = () => {
    if (!completed || manager.inventoryHoldPending) return;
    if (db.isTransaction || ackHold.run(lineage, lineage).changes !== 1) {
      throw Error("Inventory guard not cleared");
    }
    completed = false;
    restore = false;
  };
  const beginInventory = () => {
    if (db.isTransaction || arm.run(lineage).changes !== 1) {
      throw Error("Inventory guard unavailable");
    }
    restore = true;
    completed = false;
    return () => {
      completed = true;
      try {
        clearCompleted();
      } catch (error) {
        // Only retry the same acknowledgement after transient contention.
        // A changed registration leaves the marker for reconciliation.
        if (!contention(error)) completed = false;
        throw error;
      }
    };
  };
  const reconcile = () => {
    if (restore) {
      const row = held.get();
      if (row) {
        if (row.lineage !== lineage) {
          throw Error("Inventory hold identity mismatch");
        }
        // Idempotent after a crash between the manager commit and this acknowledgement.
        manager.holdUntracked();
        if (ackHold.run(lineage, lineage).changes !== 1) {
          throw Error("Inventory acknowledgement failed");
        }
      }
      restore = false;
    }
    manager.flushInventoryHold();
  };
  const pending = db.prepare(
    `SELECT 1 FROM channel_frame WHERE slot=1 AND id=? AND phase='claimed' AND deadline=? AND deadline>? AND request=? AND ${registered}`,
  );
  const next = db.prepare(
    "SELECT id FROM channel_frame WHERE slot=1 AND phase='waiting' AND deadline>?",
  );
  const claim = db.prepare(
    `UPDATE channel_frame SET phase='claimed' WHERE slot=1 AND id=? AND phase='waiting'
 AND deadline>? AND ${registered} RETURNING request,deadline`,
  );
  const answer = db.prepare(
    `UPDATE channel_frame SET phase='answered',response=? WHERE slot=1 AND id=? AND phase='claimed'
 AND request=? AND deadline=? AND deadline>? AND ${registered}`,
  );
  // A transient conflict writing the receipt must never replay the command.
  // Retain at most one response in this receiver, bound to the original claim.
  let retry: (() => void) | undefined;
  const flush = (save: () => void) => {
    retry = undefined;
    try {
      save();
    } catch (error) {
      if (contention(error)) retry = save;
      throw error;
    }
  };
  return () => {
    if (!identity.get(lineage)) throw Error("Unexpected channel identity");
    if (retry) {
      // When both stores were busy, either one may recover first.
      try {
        manager.flushInventoryHold();
      } catch (error) {
        if (!contention(error)) throw error;
      }
      flush(retry);
      return true;
    }
    // Never accept even the first request before recovering an outstanding hold.
    reconcile();
    const row = next.get(clock());
    if (!row) return false;
    const start = performance.now(), claimedAt = clock();
    const item = claim.get(row.id, claimedAt, lineage);
    if (!item) return false;
    const until = start + (Number(item.deadline) - claimedAt);
    const timely = () =>
      performance.now() < until && clock() < Number(item.deadline);
    let reply: Uint8Array | undefined;
    try {
      const request = item.request as Uint8Array;
      const { expires } = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(request),
      );
      if (
        timely() && Number(item.deadline) <= expires
      ) {
        // The channel may time out before the management frame. The
        // original claimant must still be waiting before creation and
        // before granting execution or accepting a positive sample.
        const handle = managementHandler(
          manager,
          clock,
          () =>
            !!pending.get(row.id, item.deadline, clock(), request, lineage) &&
            timely(),
        );
        reply = manager.withInventoryGuard(
          beginInventory,
          () => handle(request, expires),
        );
      }
    } catch {
      /* Invalid or interrupted management frames never count as receipts. */
    }
    flush(() => {
      if (manager.inventoryHoldPending) {
        completed = false;
        restore = true;
        saveChannelHold(db, lineage);
      } else clearCompleted();
      if (timely()) {
        answer.run(
          reply ?? null,
          row.id,
          item.request,
          item.deadline,
          clock(),
          lineage,
        );
      }
    });
    return true;
  };
}

export async function serveChannel(
  db: DatabaseSync,
  manager: WorkspaceManager,
  signal: AbortSignal,
) {
  try {
    await receiveFrames(db, manager, signal);
  } finally {
    // Do not poll during shutdown: polling could claim a fresh command.
    if (manager.inventoryHoldPending) await drainHold(db, manager);
  }
}

async function drainHold(db: DatabaseSync, manager: WorkspaceManager) {
  const deadline = performance.now() + 5000;
  do {
    let busy = false;
    try {
      manager.flushInventoryHold();
      return;
    } catch (error) {
      busy = contention(error);
    }
    try {
      saveChannelHold(db, manager.binding.lineage);
      return;
    } catch (error) {
      if (!busy && !contention(error)) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  throw Error("Manager stopped with an unsaved inventory hold");
}

async function receiveFrames(
  db: DatabaseSync,
  manager: WorkspaceManager,
  signal: AbortSignal,
) {
  // Retry attachment only for transient locks. Never recreate an attached
  // receiver: it may own a claimed command and an unsaved reply.
  const attachBy = performance.now() + 5000;
  let poll: ReturnType<typeof channelReceiver> | undefined;
  let delay = 5;
  while (!signal.aborted) {
    try {
      if (!poll && performance.now() >= attachBy) {
        throw Error("Channel attachment timed out");
      }
      poll ??= channelReceiver(db, manager);
      delay = poll() ? 5 : Math.min(100, delay * 2);
    } catch (error) {
      // Retry transient lock contention only. A claimed frame stays claimed.
      if (!contention(error)) throw error;
      delay = 25;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, delay);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
