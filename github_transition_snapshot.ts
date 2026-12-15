import type { DatabaseSync } from "node:sqlite";
import { timestamp } from "./github_intake.ts";
import {
  type TransitionIntent,
  validSavedTransition,
} from "./github_transitions.ts";
import { parseUniqueJson } from "./unique_json.ts";
const parse = (raw: unknown) =>
  parseUniqueJson(new TextEncoder().encode(String(raw)));
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw Error("Issue transition copy mismatch");
}
const positive = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

// Inspect only the detached dispatch ledger. Never infer a remote outcome
// from the current issue state or a missing write in the backup.
export function inspectIssueTransitions(db: DatabaseSync) {
  const rows = db.prepare(
    `SELECT o.id,o.issue,o.event,o.payload,o.generation,o.tries,o.receipt,o.error,
 w.intent,w.tries AS attempt,w.generation AS sentGeneration
 FROM operations o LEFT JOIN github_state_writes w ON w.operation=o.id
 WHERE o.target='github' AND o.event IN ('closed','reopened') ORDER BY o.id`,
  );
  requireMatch(
    !db.prepare(`SELECT 1 FROM github_state_writes w WHERE NOT EXISTS(
 SELECT 1 FROM operations o WHERE o.id=w.operation AND o.target='github' AND o.event IN ('closed','reopened')) LIMIT 1`)
      .get(),
  );
  const closures = new Map<
    number,
    { issue: number; bot: number; event: number; updatedAt: string }
  >();
  let pending = 0, confirmed = 0;
  const events = new Set<number>(), comments = new Set<number>();
  for (const row of rows.iterate()) {
    if (row.receipt === null && (row.tries === 0 || row.error === "not sent")) {
      continue;
    }
    requireMatch(
      row.generation === row.sentGeneration && row.tries === row.attempt &&
        positive(row.tries) && typeof row.intent === "string" &&
        typeof row.payload === "string",
    );
    const intent: TransitionIntent = parse(row.intent);
    requireMatch(
      validSavedTransition({
        id: Number(row.id),
        issue: Number(row.issue),
        event: String(row.event),
        payload: row.payload,
      }, intent),
    );
    if (row.event === "reopened") {
      const { priorClose } = parse(row.payload);
      const previous = closures.get(priorClose);
      requireMatch(
        previous && previous.issue === intent.issue &&
          previous.bot === intent.botId &&
          previous.event === intent.predecessor &&
          previous.updatedAt <= intent.updatedAt,
      );
    }
    if (row.receipt === null) {
      requireMatch(row.error === "delivery uncertain");
      pending++;
      continue;
    }
    const r = parse(row.receipt);
    requireMatch(
      row.error === null && r.kind === row.event && r.repo === intent.repo &&
        r.issue === intent.issue && r.id === row.id &&
        r.botId === intent.botId && positive(r.event) &&
        r.event !== intent.predecessor && positive(r.comment) &&
        !events.has(r.event) && !comments.has(r.comment) &&
        timestamp(r.eventAt) && timestamp(r.created) &&
        timestamp(r.updatedAt) &&
        r.eventAt >= intent.updatedAt && r.eventAt <= r.updatedAt &&
        r.created >= intent.updatedAt && r.created <= r.updatedAt,
    );
    if (row.event === "closed") {
      closures.set(r.id, {
        issue: r.issue,
        bot: r.botId,
        event: r.event,
        updatedAt: r.updatedAt,
      });
    }
    events.add(r.event);
    comments.add(r.comment);
    confirmed++;
  }
  return { pending, confirmed };
}
