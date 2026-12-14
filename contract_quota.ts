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
// Shared ordering evidence only. Never restore an allowance from SQLite.
export class ContractObservations {
  constructor(private db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS contract_observations(scope TEXT PRIMARY KEY, observed INTEGER NOT NULL, available INTEGER NOT NULL)",
    );
  }
  accept(scope: string, at: number, available: boolean) {
    return this.db.prepare(`INSERT INTO contract_observations VALUES(?,?,?)
      ON CONFLICT(scope) DO UPDATE SET observed=excluded.observed,available=excluded.available
      WHERE excluded.observed>observed OR (excluded.observed=observed AND available=1)`)
      .run(scope, at, Number(available)).changes === 1;
  }
  current(scope: string, at: number) {
    return !!this.db.prepare(
      "SELECT 1 FROM contract_observations WHERE scope=? AND observed=? AND available=1",
    ).get(scope, at);
  }
}
export class ContractQuota {
  private readonly policy: Readonly<ContractPolicy>;
  private deadline = 0;
  private expires = 0;
  private asOf = 0;
  private latest = "";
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
    this.scope = createHash("sha256").update(
      JSON.stringify([policy.contract, policy.unit]),
    ).digest("hex");
  }
  remainingMs() {
    const now = Date.now();
    try {
      if (
        this.deadline === 0 ||
        (this.observations && !this.observations.current(this.scope, this.asOf))
      ) return 0;
    } catch {
      return 0;
    }
    return now < this.asOf ? 0 : Math.max(
      0,
      Math.min(this.deadline - performance.now(), this.expires - now),
    );
  }
  available() {
    return this.remainingMs() > 0;
  }
  async refresh(signal: AbortSignal) {
    const nonce = this.latest = crypto.randomUUID();
    const { read, contract, unit, maxAgeMs } = this.policy;
    const start = performance.now();
    let entry: Entitlement | null = null;
    try {
      if (!signal.aborted) entry = structuredClone(await read(nonce, signal));
    } catch { /* Missing evidence cannot renew an allowance. */ }
    if (nonce !== this.latest) return false;
    this.deadline = 0;
    const now = Date.now();
    if (
      signal.aborted || !entry || entry.nonce !== nonce ||
      entry.contract !== contract ||
      entry.unit !== unit ||
      !Number.isSafeInteger(entry.asOf) || entry.asOf < this.asOf ||
      entry.asOf > now || entry.asOf <= this.unavailableAt
    ) return false;
    this.asOf = entry.asOf;
    const permitted = entry.active === true && entry.paidFallback === false &&
      Number.isFinite(entry.remaining) && entry.remaining > 0 &&
      Number.isSafeInteger(entry.expires) && entry.expires > now;
    if (
      this.observations &&
      !this.observations.accept(this.scope, this.asOf, permitted)
    ) return false;
    if (!permitted) {
      this.unavailableAt = entry.asOf;
      return false;
    }
    this.expires = Math.min(entry.expires, entry.asOf + maxAgeMs);
    // A backwards wall-clock jump cannot lengthen a grant.
    this.deadline = Math.min(
      start + maxAgeMs,
      performance.now() + (this.expires - now),
    );
    return this.available();
  }
}
