import { CreationHints } from "./creation_hint.ts";
import { reserveDispatch } from "./dispatch_claim.ts";
import type { Outbox } from "./outbox.ts";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export type Service = "jira" | "confluence";
export type RemoteVersion = {
  id: string;
  key: string;
  version: number;
  bodyHash: string;
  receipt: string;
};
export type Intent = {
  key: string;
  service: Service;
  issue: number;
  serial: number;
  scope: string;
  fingerprint: string;
  // Older receipts lack a binding verifiable without the original stage labels.
  reservation?: string;
  // null means a confirmed case needs its peer. Older rows without this
  // information must be reconciled manually before adding any links.
  peerId?: string | null;
  prior?: RemoteVersion;
  expectedBodyHash: string;
  // Legacy progress receipts did not bind a reviewed ranking summary.
  priorityDigest?: string;
  investigation?: {
    event: "baseline" | "proposal" | "result";
    attempt: number;
    coverage: "record" | "formal" | "incomplete";
    digest: string;
    start: number;
    end: number;
  };
};

export function investigationReceipt(intent: Intent, result: RemoteVersion) {
  const record = intent.investigation;
  if (!record) throw Error("Investigation intent required");
  return [
    "investigation",
    result.id,
    result.version,
    record.event,
    record.attempt,
    record.coverage,
    record.digest,
  ].join("/");
}

export function validTrackingReceipt(i: Intent, r: RemoteVersion) {
  const p = i.prior;
  if (
    typeof r.id !== "string" || !/^[1-9]\d{0,29}$/.test(r.id) ||
    typeof r.receipt !== "string" ||
    !Number.isSafeInteger(r.version) || r.version < 1 ||
    (p && (r.id !== p.id || r.key !== p.key || r.version < p.version))
  ) return false;
  if (i.service === "jira") {
    return !i.investigation && typeof r.key === "string" &&
      /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(r.key) &&
      r.bodyHash === (p?.bodyHash ?? i.expectedBodyHash) &&
      (p
        ? new RegExp("^jira/" + r.id + "/comment/[1-9]\\d{0,29}$").test(
          r.receipt,
        )
        : r.receipt === "jira/" + r.id + "/issue/" + r.id);
  }
  return r.key === r.id && r.version === (p?.version ?? 0) + 1 &&
    r.bodyHash === i.expectedBodyHash &&
    (i.investigation
      ? !!p && r.receipt === investigationReceipt(i, r)
      : r.receipt === "confluence/" + r.id + "/" + r.version);
}

type Step = { intent: Intent; result?: RemoteVersion };

export function reservationDigest(
  intent: Intent,
  event: string,
  payload: string,
) {
  return createHash("sha256").update(
    JSON.stringify([
      "reservation-v1",
      { ...intent, reservation: undefined },
      event,
      payload,
    ]),
  ).digest("hex");
}

export function sameVersion(a: RemoteVersion, b: RemoteVersion) {
  return a.id === b.id && a.key === b.key && a.version === b.version &&
    a.bodyHash === b.bodyHash && a.receipt === b.receipt;
}

// May share the queue's SQLite file. Persist only identifiers and digests.
// A crash between this commit and outbox acknowledgement requires no write
// to either cloud service. A pending intent only allows read reconciliation.
export class TrackingLedger {
  private db: DatabaseSync;
  readonly creations: CreationHints;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tracking_steps(
        operation TEXT PRIMARY KEY, service TEXT NOT NULL, issue INTEGER NOT NULL,
        serial INTEGER NOT NULL, intent TEXT NOT NULL, result TEXT,
        UNIQUE(service, issue, serial)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tracking_unconfirmed
        ON tracking_steps(service, issue) WHERE result IS NULL;
      CREATE INDEX IF NOT EXISTS tracking_remote
        ON tracking_steps(service,json_extract(result,'$.id'),issue);
    `);
    this.creations = new CreationHints(this.db, "tracking_steps");
  }
  close() {
    this.db.close();
  }
  private parse(row: Record<string, unknown> | undefined): Step | undefined {
    if (!row) return;
    return {
      intent: JSON.parse(String(row.intent)),
      result: row.result === null ? undefined : JSON.parse(String(row.result)),
    };
  }
  private checked(step?: Step) {
    if (
      step &&
      !this.creations.matches(
        step.intent,
        step.result?.id ?? step.intent.prior?.id,
      )
    ) throw Error("Tracking creation identity mismatch");
    return step;
  }
  get(key: string) {
    const row = this.db.prepare(
      "SELECT service,issue,serial,intent,result FROM tracking_steps WHERE operation=?",
    ).get(key);
    if (!row) return;
    const step = this.parse(row)!;
    const i = step.intent;
    if (
      i.key !== key || i.issue !== row.issue || i.serial !== row.serial ||
      i.service !== row.service
    ) {
      throw Error("Tracking reservation identity mismatch");
    }
    return this.checked(step);
  }
  // A creation, link or progress receipt (including a pre-upgrade one)
  // never attests to the content of an investigation.
  investigation(key: string) {
    const row = this.db.prepare(`
      SELECT s.*, (SELECT p.result FROM tracking_steps p
        WHERE p.issue=s.issue AND p.service=s.service AND p.serial<s.serial
        ORDER BY p.serial DESC LIMIT 1) AS previous
      FROM tracking_steps s WHERE s.operation=?`).get(key);
    const step = this.parse(row);
    if (
      !row?.previous || !step?.result || !step.intent.investigation ||
      !step.intent.prior ||
      row.issue !== step.intent.issue || row.serial !== step.intent.serial ||
      row.service !== step.intent.service || step.intent.key !== key ||
      key !== "Floorp/confluence/" + row.issue + "/" + row.serial ||
      !this.creations.matches(step.intent, step.result.id) ||
      !sameVersion(step.intent.prior, JSON.parse(String(row.previous))) ||
      step.result.id !== step.intent.prior.id ||
      step.result.key !== step.result.id ||
      step.result.version !== step.intent.prior.version + 1 ||
      step.intent.service !== "confluence" ||
      step.result.receipt !== investigationReceipt(step.intent, step.result) ||
      step.result.bodyHash !== step.intent.expectedBodyHash
    ) return;
    const { start, end } = step.intent.investigation;
    if (
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
      end <= start
    ) return;
    return {
      intent: step.intent,
      fingerprint: step.intent.fingerprint,
      issue: step.intent.issue,
      scope: step.intent.scope,
      prior: step.intent.prior,
      record: step.intent.investigation,
      result: step.result,
    };
  }
  // A public draft needs the current head. The read-only dashboard may
  // reference the last acknowledged version while a newer write is pending.
  verifiedReference(
    outbox: Outbox,
    service: Service,
    issue: number,
    scope: string,
    view: "current" | "history",
  ) {
    const row = this.db.prepare(
      `SELECT operation,serial,intent,result FROM tracking_steps
      WHERE service=? AND issue=? ${
        view === "history" ? "AND result IS NOT NULL" : ""
      }
      ORDER BY serial DESC LIMIT 1`,
    ).get(service, issue);
    const step = this.parse(row);
    if (
      !row || row.operation !== step?.intent.key ||
      row.serial !== step?.intent.serial
    ) return;
    if (!step?.result) return;
    const { intent, result } = step;
    const { receipt } = result;
    if (
      intent.scope !== scope || intent.issue !== issue ||
      intent.service !== service || !Number.isSafeInteger(intent.serial) ||
      intent.serial < 1 ||
      intent.key !==
        "Floorp/" + service + "/" + issue + "/" + intent.serial ||
      !this.creations.matches(intent, result.id) ||
      !validTrackingReceipt(intent, result) ||
      !/^[0-9a-f]{64}$/.test(result.bodyHash)
    ) return;
    const op = outbox.receivedTracking(
      issue,
      intent.serial,
      service,
      receipt,
    );
    if (
      !op ||
      reservationDigest(intent, op.event, op.payload) !== intent.reservation
    ) return;
    if (intent.investigation) {
      const record = this.investigation(intent.key);
      if (
        !record || record.scope !== scope ||
        record.result.receipt !== receipt || record.record.event !== op.event
      ) return;
    }

    return { intent, result };
  }
  head(service: Service, issue: number) {
    return this.checked(this.parse(
      this.db.prepare(
        "SELECT intent,result FROM tracking_steps WHERE service=? AND issue=? ORDER BY serial DESC LIMIT 1",
      ).get(service, issue),
    ));
  }
  confirmed(service: Service, issue: number) {
    return this.checked(this.parse(
      this.db.prepare(
        "SELECT intent,result FROM tracking_steps WHERE service=? AND issue=? AND result IS NOT NULL ORDER BY serial DESC LIMIT 1",
      ).get(service, issue),
    ));
  }
  begin(intent: Intent, authorize?: () => void) {
    return reserveDispatch(this.db, () => {
      const { service, issue, serial, key } = intent;
      const last = this.head(service, issue);
      if (
        this.get(key) ||
        (last && (!last.result || serial <= last.intent.serial ||
          intent.scope !== last.intent.scope)) ||
        JSON.stringify(intent.prior) !== JSON.stringify(last?.result)
      ) return false;
      // Only check live local policy after waiting for the writer. Never
      // classify a pre-existing operation as a new, unsent reservation.
      authorize?.();
      return !!this.db.prepare(
        "INSERT INTO tracking_steps(operation,service,issue,serial,intent) VALUES(?,?,?,?,?)",
      ).run(key, service, issue, serial, JSON.stringify(intent)).changes;
    });
  }
  confirm(intent: Intent, result: RemoteVersion) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const confirmed = this.saveReceipt(intent, result);
      this.db.exec("COMMIT");
      return confirmed;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  private saveReceipt(intent: Intent, result: RemoteVersion) {
    const step = this.get(intent.key);
    const candidate = this.creations.get(intent.key);
    if (candidate !== undefined && candidate !== result.id) return false;
    if (
      (intent.investigation &&
        (intent.service !== "confluence" || !intent.prior ||
          result.version !== intent.prior.version + 1 ||
          result.bodyHash !== intent.expectedBodyHash ||
          result.receipt !== investigationReceipt(intent, result))) ||
      !step || JSON.stringify(step.intent) !== JSON.stringify(intent) ||
      (intent.prior && (intent.prior.id !== result.id ||
        intent.prior.key !== result.key ||
        intent.prior.version > result.version)) ||
      this.db.prepare(
        "SELECT 1 FROM tracking_steps WHERE service=? AND issue<>? AND json_extract(result,'$.id')=? LIMIT 1",
      ).get(intent.service, intent.issue, result.id)
    ) return false;
    if (step.result) return sameVersion(step.result, result);
    return !!this.db.prepare(
      "UPDATE tracking_steps SET result=? WHERE operation=? AND result IS NULL",
    ).run(JSON.stringify(result), intent.key).changes;
  }
}
