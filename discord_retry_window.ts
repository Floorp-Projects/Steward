import type { DatabaseSync } from "node:sqlite";
import { discordId } from "./discord_id.ts";

export type RetryLimits = {
  minMs: number;
  maxMs: number;
  attempts: number;
  windowMs: number;
};
export function validateLimits(
  { minMs, maxMs, attempts, windowMs }: RetryLimits,
) {
  if (
    ![minMs, maxMs, attempts, windowMs].every((n) =>
      Number.isSafeInteger(n) && n > 0 && n <= 2147483647
    ) || minMs > maxMs
  ) throw Error("Invalid Gateway retry policy");
}
function validTime(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw Error("Invalid Gateway retry time");
  }
}

function* attemptsFor(db: DatabaseSync, account: string) {
  let previous = 0;
  for (
    const { started, delay, until_ms, expires } of db.prepare(
      "SELECT started,delay,until_ms,expires FROM discord_connect_attempts WHERE account=? ORDER BY started",
    ).iterate(account)
  ) {
    validTime(started);
    validTime(delay);
    validTime(until_ms);
    validTime(expires);
    if (
      started < previous || !delay || delay > 2147483647 ||
      until_ms < started + delay || expires <= started ||
      expires - started > 2147483647
    ) throw Error("Inconsistent Gateway retry record");
    previous = until_ms;
    yield { started, until_ms, expires };
  }
}

// Handoffs store an alias. Only a pinned route carries the Bot ID.
function checkRoute(db: DatabaseSync, account: string) {
  const routes = db.prepare(
    "SELECT DISTINCT account FROM discord_routes LIMIT 2",
  ).all();
  if (routes.some((row) => row.account !== account)) {
    throw Error("Gateway route changed");
  }
  return routes.length === 1;
}

// Detached copy only. Historical attempts may already have expired. Do not
// infer a live provider budget or current receiver from local timestamps.
export function inspectGatewayWindow(db: DatabaseSync) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='discord_connect_attempts'",
    ).get()
  ) return null;
  const accounts = db.prepare(
    "SELECT DISTINCT account FROM discord_connect_attempts LIMIT 2",
  ).all();
  if (!accounts.length) {
    return { retained: 0, notBefore: null, routeVerified: false };
  }
  const account = accounts[0].account;
  if (
    accounts.length !== 1 || !discordId(account)
  ) throw Error("Unverified Gateway account");
  let retained = 0, notBefore = 0;
  for (const row of attemptsFor(db, account)) {
    retained++;
    notBefore = row.until_ms;
  }
  return { retained, notBefore, routeVerified: checkRoute(db, account) };
}

// Per bot, across all guilds on this inbox. Charge before opening even if
// no HELLO arrives. No SQLite transaction spans transport or operator code.
export class DiscordRetryWindow {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS discord_connect_attempts(
 account TEXT NOT NULL,started INTEGER NOT NULL,delay INTEGER NOT NULL,
 until_ms INTEGER NOT NULL,expires INTEGER NOT NULL,
 PRIMARY KEY(account,started))`);
  }
  claim(account: string, now: number, limits: RetryLimits, jitter: number) {
    validateLimits(limits);
    validTime(now);
    if (
      !discordId(account) || !(jitter >= 0 && jitter < 1) ||
      !Number.isFinite(jitter)
    ) throw Error("Invalid Gateway attempt");
    const { windowMs, attempts, minMs, maxMs } = limits;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      checkRoute(this.db, account);
      if (
        this.db.prepare(
          "SELECT 1 FROM discord_connect_attempts WHERE account<>? LIMIT 1",
        ).get(account)
      ) throw Error("Gateway account changed");
      const rows = attemptsFor(this.db, account);
      const live: number[] = [];
      let nextAt = 0;
      for (const { started, until_ms, expires } of rows) {
        if (started > now) throw Error("Gateway clock moved backwards");
        nextAt = Math.max(nextAt, until_ms);
        if (expires > now || started + windowMs > now) {
          live.push(Math.max(expires, started + windowMs));
        }
      }
      live.sort((a, b) => a - b);
      if (live.length >= attempts) {
        const release = live[live.length - attempts];
        nextAt = Math.max(nextAt, release);
      }
      if (nextAt > now) return { wait: nextAt } as const;
      const base = Math.min(maxMs, minMs * 2 ** Math.min(live.length, 31));
      const delay = Math.min(maxMs, base + Math.floor(base * jitter));
      validTime(now + delay);
      validTime(now + windowMs);
      this.db.prepare(
        "DELETE FROM discord_connect_attempts WHERE account=? AND expires<=? AND started<=?",
      ).run(account, now, now - windowMs);
      const until = Math.max(
        now + delay,
        attempts === 1
          ? now + windowMs
          : live.length + 1 === attempts
          ? Math.min(live[0], now + windowMs)
          : 0,
      );
      const result = this.db.prepare(
        "INSERT INTO discord_connect_attempts VALUES(?,?,?,?,?)",
      ).run(account, now, delay, until, now + windowMs);
      if (result.changes !== 1) throw Error("Missing Gateway reservation");
      this.db.exec("COMMIT");
      return { started: now, delay } as const;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  disconnected(account: string, started: number, now: number) {
    validTime(now);
    if (now < started) throw Error("Gateway clock moved backwards");
    const row = this.db.prepare(
      `UPDATE discord_connect_attempts SET until_ms=max(until_ms,?+delay)
 WHERE account=? AND started=? AND started=(SELECT max(started) FROM discord_connect_attempts WHERE account=?)
 RETURNING until_ms`,
    ).get(now, account, started, account);
    validTime(row?.until_ms);
    return row.until_ms;
  }
}
