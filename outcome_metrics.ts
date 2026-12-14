import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "./controls.ts";
import { timestamp } from "./github_intake.ts";
import { receivedSeconds } from "./metrics.ts";
import {
  confirmedFixes,
  installMergeEvidence,
  visible,
} from "./outcome_evidence.ts";
import { type Queue, REPO } from "./queue.ts";

type Reason = "recurrence" | "misclassification" | "other";
type Regression = "regression" | "clear";
export interface OutcomeDecision {
  issue: number;
  eventId: number;
  decisionId: number;
  previous?: number;
  observedAt: string;
  outcome: Reason | Regression;
}
type EventRow = {
  id: number;
  issue: number;
  event: string;
  ts: string;
  detail: string | null;
  outcome?: OutcomeDecision["outcome"];
  followUp?: OutcomeDecision["outcome"];
};

const positive = (n: unknown): n is number =>
  typeof n === "number" &&
  Number.isSafeInteger(n) && n > 0;
const instant = (value: unknown) =>
  timestamp(value) ? Date.parse(value) / 1000 : NaN;
// Project only timing. Never load reports or comment bodies.
const events = `SELECT h.id,j.issue,h.event,h.ts,
  CASE WHEN h.event IN ('opened','backlog') THEN
    CASE WHEN h.detail='' THEN ''
      WHEN json_valid(h.detail) THEN json_object('received',json_extract(h.detail,'$.received')) END
  END AS detail`;
const joins = `FROM jobs j LEFT JOIN github_intake g ON g.issue=j.issue
  LEFT JOIN history h ON h.issue=j.issue`;

function reopened(row: EventRow) {
  return row.event === "reopened" || row.event === "human-reopened";
}

function caseTiming() {
  return {
    received: NaN,
    opened: false,
    previous: NaN,
    claimed: null as number | null,
    working: 0,
    first: Infinity,
    unknown: false,
  };
}
type Timing = ReturnType<typeof caseTiming>;

function observe(row: EventRow, t: Timing) {
  const at = receivedSeconds(row.ts, "");
  if (row.event === "opened" || row.event === "backlog") {
    t.received = t.opened ? NaN : receivedSeconds(row.ts, row.detail);
    t.opened = true;
    t.previous = at;
    if (at > t.first) t.working = NaN;
    return;
  }
  if (!row.event || at > t.first) return;
  if (!(at >= t.previous)) t.working = NaN;
  t.previous = at;
  if (row.event === "claimed") {
    if (t.claimed !== null) t.working = NaN;
    t.claimed = at;
  } else if (
    ["qa", "blocked", "reporter", "failure", "human-closed"].includes(row.event)
  ) {
    if (t.claimed !== null) {
      t.working += at - t.claimed;
      t.claimed = null;
    } else if (row.event === "qa" || row.event === "reporter") t.working = NaN;
  }
}

function response(timings: Map<number, Timing>, start: number, end: number) {
  let eligible = 0,
    count = 0,
    noReceipt = 0,
    unknownTime = 0,
    unknownIntake = 0;
  let elapsed = 0, occupied = 0, waiting = 0, breakdownCount = 0;
  for (const t of timings.values()) {
    if (!Number.isFinite(t.received)) {
      unknownIntake++;
      continue;
    }
    if (t.received < start || t.received >= end) continue;
    eligible++;
    if (t.unknown || t.first < t.received) {
      unknownTime++;
      continue;
    }
    if (t.first >= end) {
      noReceipt++;
      continue;
    }
    count++;
    const duration = t.first - t.received;
    elapsed += duration;
    const working = t.working + (t.claimed === null ? 0 : t.first - t.claimed);
    if (working >= 0 && working <= duration) {
      breakdownCount++;
      occupied += working;
      waiting += duration - working;
    }
  }
  return {
    eligible,
    count,
    meanSeconds: count ? elapsed / count : null,
    breakdownCount,
    meanWorkingSeconds: breakdownCount ? occupied / breakdownCount : null,
    meanWaitingSeconds: breakdownCount ? waiting / breakdownCount : null,
    noReceipt,
    unknownTime,
    unknownIntake,
  };
}

type Subject = {
  kind: "fix" | "reopen";
  previous: number;
  outcome: OutcomeDecision["outcome"] | null;
};

function summary() {
  const reopenReasons = {
    total: 0,
    recurrence: 0,
    misclassification: 0,
    other: 0,
    unclassified: 0,
  };
  const fixes = new Map<number, "confirmed" | "clear" | "unclassified">();
  return {
    add(row: EventRow, outcome: EventRow["outcome"]) {
      if (reopened(row)) {
        reopenReasons.total++;
        if (
          outcome === "recurrence" || outcome === "misclassification" ||
          outcome === "other"
        ) {
          reopenReasons[outcome]++;
        } else reopenReasons.unclassified++;
        return;
      }
      const prior = fixes.get(row.issue);
      if (prior === "confirmed") return;
      if (outcome === "regression") fixes.set(row.issue, "confirmed");
      else if (outcome !== "clear" || prior === "unclassified") {
        fixes.set(row.issue, "unclassified");
      } else fixes.set(row.issue, "clear");
    },
    result() {
      const regression = {
        fixed: fixes.size,
        confirmed: 0,
        clear: 0,
        unclassified: 0,
        rate: null as number | null,
      };
      for (const result of fixes.values()) regression[result]++;
      if (regression.fixed && !regression.unclassified) {
        regression.rate = regression.confirmed / regression.fixed;
      }
      return { reopenReasons, regression };
    },
  };
}

// Same cohort, two observation cutoffs. A backdated observation entered
// after the month closed cannot change the original month-end decision.
const decision = `CASE WHEN h.event IN ('closed','reopened','human-reopened')
  THEN (SELECT d.outcome FROM outcome_decisions d
    WHERE d.event_id=h.id AND d.observed>=? AND d.observed*1000<=d.recorded_ms
      AND d.recorded_ms<? AND length(trim(d.actor))>0
    ORDER BY d.observed DESC LIMIT 1) END`;

function install(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS outcome_decisions(
      decision INTEGER PRIMARY KEY,event_id INTEGER NOT NULL,previous INTEGER NOT NULL,
      observed INTEGER NOT NULL,outcome TEXT NOT NULL,actor TEXT,recorded_ms INTEGER,
      UNIQUE(event_id,previous));
      CREATE INDEX IF NOT EXISTS outcomes_as_of ON outcome_decisions(event_id,observed DESC);
      CREATE INDEX IF NOT EXISTS github_response_times ON operations(issue,id)
        WHERE target='github' AND event IN ('reporter','closed','reopened');`);
    // Legacy decisions remain inspectable without inventing an actor or date.
    const columns = db.prepare("PRAGMA table_info(outcome_decisions)").all()
      .map((c) => c.name);
    if (!columns.includes("actor")) {
      db.exec("ALTER TABLE outcome_decisions ADD COLUMN actor TEXT");
    }
    if (!columns.includes("recorded_ms")) {
      db.exec("ALTER TABLE outcome_decisions ADD COLUMN recorded_ms INTEGER");
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS outcome_latest ON outcome_decisions(event_id,recorded_ms DESC,observed DESC)",
    );
    installMergeEvidence(db);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export class OutcomeLedger {
  constructor(private q: Queue, private db: DatabaseSync) {
    install(db);
  }

  // Expose no actor, exact decision timestamps or machine evidence in the UI.
  subjects(ids: number[]) {
    const result = new Map<number, Subject>();
    const wanted = [...new Set(ids.filter(positive))];
    if (!wanted.length) return result;
    this.db.exec("SAVEPOINT outcome_subjects");
    try {
      const fixes = confirmedFixes(this.db, wanted);
      const rows = this.db.prepare(
        `SELECT h.id,h.event,h.ts,d.decision,d.outcome,d.actor,d.recorded_ms
        FROM history h JOIN jobs j ON j.issue=h.issue
        LEFT JOIN github_intake g ON g.issue=j.issue
        LEFT JOIN outcome_decisions d ON d.decision=(SELECT decision FROM outcome_decisions
          WHERE event_id=h.id ORDER BY recorded_ms DESC,observed DESC LIMIT 1)
        WHERE ${visible} AND h.event IN ('closed','reopened','human-reopened')
        AND h.id IN (SELECT value FROM json_each(?))`,
      );
      for (const row of rows.iterate(JSON.stringify(wanted))) {
        const id = Number(row.id), fix = row.event === "closed";
        if (
          fix
            ? !fixes.has(id)
            : !(receivedSeconds(String(row.ts), "") * 1000 <= Date.now())
        ) continue;
        result.set(id, {
          kind: fix ? "fix" : "reopen",
          previous: Number(row.decision ?? 0),
          outcome: row.actor && row.recorded_ms !== null
            ? row.outcome as Subject["outcome"]
            : null,
        });
      }
      return result;
    } finally {
      this.db.exec("RELEASE outcome_subjects");
    }
  }

  history(user: Principal, issue: number, eventId: number) {
    if (
      !positive(issue) || !positive(eventId) || !user.id.trim() ||
      !user.grants.includes("decision")
    ) return [];
    return this.db.prepare(
      `SELECT d.decision,d.previous,d.observed,d.outcome,d.actor,d.recorded_ms
       FROM outcome_decisions d JOIN history h ON h.id=d.event_id
       JOIN jobs j ON j.issue=h.issue LEFT JOIN github_intake g ON g.issue=j.issue
       WHERE ${visible} AND h.issue=? AND h.id=? ORDER BY d.recorded_ms,d.observed`,
    ).all(issue, eventId).map((d) => ({
      decisionId: Number(d.decision),
      previous: Number(d.previous),
      observedAt: new Date(Number(d.observed) * 1000).toISOString(),
      outcome: d.outcome as OutcomeDecision["outcome"],
      actor: d.actor as string | null,
      recordedAt: d.recorded_ms === null
        ? null
        : new Date(Number(d.recorded_ms)).toISOString(),
    }));
  }
  // Human classification is a separate decision, never inferred from a reopen
  // or a failing test. Corrections name the last decision and preserve history.
  classify(
    user: Principal,
    input: OutcomeDecision,
    request?: { id: string; intent: string },
  ) {
    const { issue, eventId, decisionId, previous = 0, observedAt, outcome } =
      input;
    if (
      !positive(issue) || !positive(eventId) || !positive(decisionId) ||
      (previous !== 0 && !positive(previous))
    ) return false;
    return this.q.auditedCommand(user.id, "decision", issue, () => {
      if (!user.id.trim() || !user.grants.includes("decision")) return false;
      const row = this.db.prepare(
        `${events} ${joins} WHERE ${visible} AND j.issue=? AND h.id=?`,
      ).get(issue, eventId) as EventRow | undefined;
      if (!row) return false;
      const time = instant(observedAt);
      const recorded = Date.now();
      if (!(time * 1000 <= recorded)) return false;
      if (reopened(row)) {
        if (
          !["recurrence", "misclassification", "other"].includes(outcome) ||
          !(time >= receivedSeconds(row.ts, ""))
        ) return false;
      } else if (
        row.event !== "closed" || !["regression", "clear"].includes(outcome) ||
        !(time >= (confirmedFixes(this.db, [eventId]).get(eventId) ?? NaN))
      ) return false;
      const prior = this.db.prepare(
        "SELECT decision,observed,recorded_ms FROM outcome_decisions WHERE event_id=? ORDER BY recorded_ms DESC,observed DESC LIMIT 1",
      ).get(eventId);
      if (
        (prior?.decision ?? 0) !== previous ||
        (prior && prior.recorded_ms !== null &&
          (Number(prior.observed) >= time ||
            Number(prior.recorded_ms) > recorded))
      ) return false;
      return !!this.db.prepare(
        "INSERT OR IGNORE INTO outcome_decisions(decision,event_id,previous,observed,outcome,actor,recorded_ms) VALUES(?,?,?,?,?,?,?)",
      )
        .run(decisionId, eventId, previous, time, outcome, user.id, recorded)
        .changes;
    }, request && { ...request, forbidden: !user.grants.includes("decision") });
  }

  // Intake cohort and decisions observed in [from, until). A missing older
  // receipt time cannot be replaced by the lookup time, issue update or a
  // later, different comment. Historical withdrawn posts with confirmed
  // receipts did reach the reporter and still count.
  private replies() {
    const timings = new Map<number, Timing>();
    const rows = this.db.prepare(
      `SELECT o.id,o.issue,o.event,
       CASE WHEN json_valid(o.receipt) THEN o.receipt END AS receipt,
       CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.job.attempt') END AS attempt
       FROM operations o JOIN jobs j ON j.issue=o.issue
       LEFT JOIN github_intake g ON g.issue=o.issue
       WHERE ${visible} AND o.target='github' AND o.event IN ('reporter','closed','reopened')
       AND o.receipt IS NOT NULL AND o.tries>0 AND o.error IS NULL
       ORDER BY o.issue,o.id`,
    );
    for (const row of rows.iterate()) {
      const id = Number(row.issue);
      const t = timings.get(id) ?? caseTiming();
      timings.set(id, t);
      const r = row.receipt && JSON.parse(String(row.receipt));
      const sent = instant(r?.created);
      const valid = r?.issue === id && positive(r.botId) &&
        positive(r.comment) &&
        Number.isFinite(sent) && (row.event === "reporter"
          ? r.kind === "question" && positive(r.attempt) &&
            r.attempt === row.attempt
          : r.kind === row.event && r.id === row.id && r.repo === REPO &&
            positive(r.event) &&
            instant(r.updatedAt) >= sent);
      if (valid) {
        t.first = Math.min(t.first, sent);
      } else if (!Number.isFinite(t.first)) {
        t.unknown = true;
      }
    }
    return timings;
  }

  measure(from: Date, until: Date) {
    const start = from.getTime() / 1000, end = until.getTime() / 1000;
    if (!(start < end)) throw Error("Invalid observation period");
    // Nest inside the dashboard's read transaction or take our own snapshot.
    this.db.exec("SAVEPOINT outcome_snapshot");
    try {
      const timings = this.replies();
      const repairs = confirmedFixes(this.db);
      const period = summary(), followUp = summary();
      const now = Date.now() + 1;
      const rows = this.db.prepare(
        `${events}, ${decision} AS outcome, ${decision} AS followUp
        ${joins} AND h.event IN ('opened','backlog','claimed','qa','blocked','reporter',
          'failure','human-closed','closed','reopened','human-reopened')
        WHERE ${visible} ORDER BY j.issue,h.id`,
      );
      for (
        const item of rows.iterate(
          start,
          Math.min(now, until.getTime()),
          start,
          now,
        )
      ) {
        const row = item as EventRow;
        const t = timings.get(row.issue) ?? caseTiming();
        timings.set(row.issue, t);
        observe(row, t);
        const at = reopened(row)
          ? receivedSeconds(row.ts, "")
          : repairs.get(row.id);
        if (at === undefined || !(at >= start && at < end)) continue;
        period.add(row, row.outcome);
        followUp.add(row, row.followUp);
      }
      return {
        firstResponse: response(timings, start, end),
        ...period.result(),
        followUp: followUp.result(),
      };
    } finally {
      this.db.exec("RELEASE outcome_snapshot");
    }
  }
}
