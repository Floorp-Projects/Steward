import { beforeDeadline } from "./service_deadline.ts";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
// Normalized observation from the approved contract provider. No automatic
// purchase, reset or allowance inferred from a CLI error or a previous run.
export type Entitlement = {
  contract: string;
  unit: string;
  nonce: string;
  asOf: number;
  expires: number;
  active: boolean;
  paidFallback: boolean;
  remaining: number;
};
export type ContractPolicy = {
  contract: string;
  unit: string;
  maxAgeMs: number;
  read: (nonce: string, signal: AbortSignal) => Promise<Entitlement | null>;
};
export type ContractScope = Pick<ContractPolicy, "contract" | "unit">;
function fingerprint({ contract, unit }: ContractScope) {
  return createHash("sha256").update(JSON.stringify([contract, unit])).digest(
    "hex",
  );
}
const outcomes = [
  "positive",
  "exhausted",
  "inactive",
  "paid",
  "invalid",
] as const;
type Outcome = typeof outcomes[number];
function assess(e: Entitlement, now: number): Outcome {
  if (e.active === false) return "inactive";
  if (e.paidFallback === true) return "paid";
  if (
    e.active !== true || e.paidFallback !== false ||
    !Number.isFinite(e.remaining) || e.remaining < 0 ||
    !Number.isSafeInteger(e.expires) || e.expires <= now
  ) return "invalid";
  return e.remaining === 0 ? "exhausted" : "positive";
}
// Shared ordering evidence only. Never restore an allowance from SQLite.
export class ContractObservations {
  constructor(private db: DatabaseSync, private tx: <T>(fn: () => T) => T) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS contract_observations(scope TEXT PRIMARY KEY, observed INTEGER NOT NULL, available INTEGER NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS contract_reports(scope TEXT PRIMARY KEY, observed INTEGER NOT NULL, outcome TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS contract_reads(scope TEXT PRIMARY KEY,attempt TEXT NOT NULL,started INTEGER NOT NULL,failed INTEGER NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS contract_epochs(scope TEXT PRIMARY KEY,epoch TEXT NOT NULL)",
    );
  }
  begin(scope: string, attempt: string) {
    return this.tx(() => {
      this.db.prepare("INSERT OR IGNORE INTO contract_epochs VALUES(?,?)").run(
        scope,
        attempt,
      );
      this.db.prepare("INSERT OR REPLACE INTO contract_reads VALUES(?,?,?,0)")
        .run(scope, attempt, Date.now());
      return String(
        this.db.prepare("SELECT epoch FROM contract_epochs WHERE scope=?").get(
          scope,
        )!.epoch,
      );
    });
  }
  fail(scope: string, attempt: string, cancelled: boolean) {
    this.tx(() => {
      const row = this.db.prepare(
        "UPDATE contract_reads SET failed=1 WHERE scope=? AND attempt=? AND failed=0",
      ).run(scope, attempt);
      // A newer failed read invalidates earlier live grants and in-flight
      // reads. Cancelling a local monitor is not a provider outage.
      if (row.changes && !cancelled) {
        this.db.prepare("UPDATE contract_epochs SET epoch=? WHERE scope=?").run(
          crypto.randomUUID(),
          scope,
        );
      }
    });
  }
  readStatus(scope: ContractScope) {
    const row = this.db.prepare(
      "SELECT started,failed FROM contract_reads WHERE scope=?",
    ).get(fingerprint(scope));
    if (!row) return null;
    const started = Number(row.started);
    if (
      !Number.isSafeInteger(started) || started <= 0 ||
      started > 8640000000000000
    ) throw Error("Invalid observation time");
    return { started, state: row.failed === 0 ? "pending" : "failed" };
  }
  // A historical observation is not a live entitlement. Never expose the
  // contract name, balance, unit, challenge or a provider error.
  report(scope: ContractScope) {
    try {
      const row = this.db.prepare(
        `SELECT r.observed,r.outcome,r.expires,o.available FROM contract_reports r
        JOIN contract_observations o ON o.scope=r.scope AND o.observed=r.observed WHERE r.scope=?`,
      ).get(fingerprint(scope));
      if (!row) return null;
      const observed = Number(row.observed),
        expires = Number(row.expires),
        outcome = row.outcome as Outcome;
      const now = Date.now();
      if (
        !Number.isSafeInteger(observed) || observed <= 0 || observed > now ||
        !Number.isSafeInteger(expires) || expires < observed ||
        expires > 8640000000000000 ||
        !outcomes.includes(outcome) ||
        row.available !== Number(outcome === "positive")
      ) return null;
      return { observed, expires, outcome, expired: now >= expires };
    } catch {
      return null;
    }
  }
  accept(
    scope: string,
    at: number,
    outcome: Outcome,
    expires: number,
    attempt?: string,
  ) {
    return this.tx(() => {
      const available = outcome === "positive";
      const accepted =
        this.db.prepare(`INSERT INTO contract_observations VALUES(?,?,?)
      ON CONFLICT(scope) DO UPDATE SET observed=excluded.observed,available=excluded.available
      WHERE excluded.observed>observed OR (excluded.observed=observed AND (available=1 OR excluded.available=0))`)
          .run(scope, at, Number(available)).changes === 1;
      if (accepted) {
        this.db.prepare(
          `INSERT INTO contract_reports VALUES(?,?,?,?)
          ON CONFLICT(scope) DO UPDATE SET observed=excluded.observed,outcome=excluded.outcome,
          expires=CASE WHEN observed=excluded.observed THEN min(expires,excluded.expires)
          ELSE excluded.expires END`,
        ).run(scope, at, outcome, expires);
        if (attempt) {
          this.db.prepare(
            "DELETE FROM contract_reads WHERE scope=? AND attempt=?",
          ).run(scope, attempt);
        }
      }
      return accepted;
    });
  }
  // Shared evidence can only shorten an existing live grant.
  bound(scope: string, at: number, epoch: string) {
    const row = this.db.prepare(
      `SELECT expires FROM contract_observations JOIN contract_reports USING(scope, observed)
      JOIN contract_epochs USING(scope)
      WHERE scope=? AND observed=? AND available=1 AND outcome='positive' AND epoch=?`,
    ).get(scope, at, epoch);
    return Number.isSafeInteger(row?.expires) ? Number(row!.expires) : 0;
  }
}
export class ContractQuota {
  private readonly policy: Readonly<ContractPolicy>;
  private deadline = 0;
  private expires = 0;
  private asOf = 0;
  private latest = "";
  private epoch = "";
  private unavailableAt = -1;
  private readonly scope: string;
  constructor(
    policy: ContractPolicy,
    private observations?: ContractObservations,
  ) {
    if (
      !policy.contract.trim() || !policy.unit.trim() ||
      typeof policy.read !== "function" ||
      !Number.isSafeInteger(policy.maxAgeMs) || policy.maxAgeMs < 1 ||
      policy.maxAgeMs > 2147483647
    ) throw Error("Invalid quota policy");
    this.policy = Object.freeze({ ...policy });
    this.scope = fingerprint(this.policy);
  }
  remainingMs() {
    // Anchor a newly shortened deadline before a possibly blocking read.
    const start = performance.now();
    const before = Date.now();
    try {
      if (this.deadline === 0) return 0;
      if (this.observations) {
        this.expires = Math.min(
          this.expires,
          this.observations.bound(this.scope, this.asOf, this.epoch),
        );
        this.deadline = Math.min(
          this.deadline,
          start + Math.max(0, this.expires - before),
        );
      }
    } catch {
      return 0;
    }
    const now = Date.now();
    return now < this.asOf || before < this.asOf ? 0 : Math.max(
      0,
      Math.min(this.deadline - performance.now(), this.expires - now),
    );
  }
  // A live allowance can guard a write only on the connection that owns it.
  validFor(observations: ContractObservations) {
    return this.observations === observations && this.available();
  }
  available() {
    return this.remainingMs() > 0;
  }
  async refresh(signal: AbortSignal) {
    const nonce = this.latest = crypto.randomUUID();
    const attempt = crypto.randomUUID();
    try {
      const epoch = this.observations?.begin(this.scope, attempt) ?? "";
      const recorded = await this.observe(signal, nonce, attempt, epoch);
      if (recorded !== null) return recorded;
    } catch {
      if (nonce === this.latest) this.deadline = 0;
    }
    // A storage outage leaves an unresolved marker for the operator.
    try {
      this.observations?.fail(this.scope, attempt, signal.aborted);
    } catch { /* unavailable */ }
    return false;
  }
  private async observe(
    signal: AbortSignal,
    nonce: string,
    attempt: string,
    epoch: string,
  ) {
    const { read, contract, unit, maxAgeMs } = this.policy;
    const start = performance.now();
    let entry: Entitlement | null = null;
    try {
      entry = structuredClone(
        await beforeDeadline(start + maxAgeMs, (s) => read(nonce, s), signal),
      );
    } catch { /* Missing evidence cannot renew an allowance. */ }
    const superseded = nonce !== this.latest;
    const previousDeadline = this.deadline;
    if (!superseded) this.deadline = 0;
    const now = Date.now();
    if (
      signal.aborted || !entry || entry.nonce !== nonce ||
      entry.contract !== contract ||
      entry.unit !== unit ||
      !Number.isSafeInteger(entry.asOf) || entry.asOf <= 0 ||
      entry.asOf < this.asOf ||
      entry.asOf > now || entry.asOf < this.unavailableAt
    ) return null;
    const same = entry.asOf === this.asOf && this.expires > 0;
    const outcome = assess(entry, now), permitted = outcome === "positive";
    if (permitted && entry.asOf === this.unavailableAt) return null;
    const until = Number.isSafeInteger(entry.expires)
      ? Math.max(entry.asOf, Math.min(entry.expires, entry.asOf + maxAgeMs))
      : entry.asOf;
    // Superseded requests can only narrow a grant, never refresh one.
    // Order denials by provider observation time, not by network arrival.
    if (superseded && permitted) {
      if (same && until < this.expires) {
        this.expires = until;
        this.deadline = Math.min(
          previousDeadline,
          performance.now() + Math.max(0, until - now),
        );
        this.observations?.accept(this.scope, entry.asOf, outcome, until);
      }
      return null;
    }
    this.asOf = entry.asOf;
    if (!permitted) {
      this.deadline = 0;
      this.unavailableAt = entry.asOf;
    }
    if (
      this.observations &&
      !this.observations.accept(this.scope, this.asOf, outcome, until, attempt)
    ) return null;
    if (!permitted) return false;
    this.epoch = epoch;
    this.expires = same ? Math.min(this.expires, until) : until;
    // A backwards wall-clock jump cannot lengthen a grant.
    this.deadline = Math.min(
      same && previousDeadline > 0 ? previousDeadline : Infinity,
      start + maxAgeMs,
      performance.now() + (this.expires - now),
    );
    return this.available();
  }
}
