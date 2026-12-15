import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "./controls.ts";
import type { Queue } from "./queue.ts";
import {
  deliveryEvents,
  type DeliveryException,
  serviceNames,
} from "./ui/delivery_types.ts";

function fingerprint(
  row: Record<string, unknown>,
  generation: unknown,
  context: unknown[],
) {
  const [tries, ...observed] = context;
  return createHash("sha256").update(
    JSON.stringify([
      "delivery",
      row.id,
      row.issue,
      row.target,
      row.event,
      row.content,
      tries,
      generation,
      ...observed,
    ]),
  ).digest("hex");
}

// Reset only a negative delivery result. A new budget is not permission
// to publish: the normal service dispatcher still owns every preflight.
export class DeliveryReviews {
  constructor(private q: Queue, private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS delivery_reviews(
 operation INTEGER NOT NULL,generation INTEGER NOT NULL,source TEXT NOT NULL,
 actor TEXT NOT NULL,command TEXT NOT NULL,reason TEXT NOT NULL,
 PRIMARY KEY(operation,generation),UNIQUE(actor,command));
 CREATE TABLE IF NOT EXISTS delivery_review_context(
 source TEXT PRIMARY KEY,observed TEXT NOT NULL)`);
  }
  private *entries(issue?: number, page?: { before?: number; limit: number }) {
    const mode = this.q.mode(), epoch = this.q.modeRevision();
    const filter = issue !== undefined
      ? "AND o.issue=?"
      : page?.before !== undefined
      ? "AND o.id<?"
      : "";
    const params = issue !== undefined
      ? [issue]
      : page?.before !== undefined
      ? [page.before]
      : [];
    const rows = this.db.prepare(
      `SELECT o.id,o.issue,o.target,o.event,o.tries,o.generation,o.withdrawn,
 o.error IS 'not sent' AS absent,
 CASE WHEN o.error='not sent' AND o.withdrawn=0 THEN o.payload END AS content,
 j.stage,j.attempt,j.hold,g.revision AS intake,
 coalesce((SELECT max(h.id) FROM history h WHERE h.issue=o.issue),0) AS revision
 FROM operations o JOIN jobs j ON j.issue=o.issue LEFT JOIN github_intake g ON g.issue=j.issue
 WHERE o.receipt IS NULL AND o.tries>0 AND (o.error IS NOT 'not sent' OR (o.withdrawn=0 AND o.tries>=3))
 AND j.hold IS NOT 'security' AND g.pending IS NOT 1
 ${filter} ORDER BY o.id ${page ? "DESC" : "ASC"}`,
    ).iterate(...params);
    let found = 0;
    for (const row of rows) {
      const { target, event, tries, generation, id } = row;
      if (typeof target !== "string" || !Object.hasOwn(serviceNames, target)) {
        continue;
      }
      const context = [
        tries,
        epoch,
        row.revision,
        row.intake,
        row.stage,
        row.attempt,
        row.hold,
      ];
      const item: DeliveryException = {
        reservation: Number(id),
        issue: Number(row.issue),
        revision: Number(row.revision),
        target: target as DeliveryException["target"],
        kind: typeof event === "string" && Object.hasOwn(deliveryEvents, event)
          ? event as DeliveryException["kind"]
          : "other",
        state: row.absent === 1
          ? "exhausted"
          : row.withdrawn === 1
          ? "withdrawn"
          : "uncertain",
        tries: Number(tries),
      };
      if (
        mode === "running" && item.state === "exhausted" &&
        item.kind !== "other" &&
        row.withdrawn === 0 && typeof row.content === "string" &&
        typeof event === "string" &&
        Number.isSafeInteger(id) && Number.isSafeInteger(tries) &&
        typeof generation === "number" && Number.isSafeInteger(generation) &&
        generation >= 0 && generation < Number.MAX_SAFE_INTEGER
      ) {
        item.source = fingerprint(row, generation, context);
      }
      yield { item, context, id: Number(id), generation: Number(generation) };
      if (page && ++found > page.limit) break;
    }
  }
  page(limit: number, before?: number) {
    const items = Array.from(
      this.entries(undefined, { limit, before }),
      ({ item }) => item,
    );
    const more = items.length > limit;
    if (more) items.pop();
    return {
      deliveryExceptions: items,
      deliveryNext: more ? items[items.length - 1].reservation : null,
    };
  }
  list() {
    return Array.from(this.entries(), ({ item }) => item);
  }
  decide(
    user: Principal,
    issue: number,
    revision: number,
    source: string,
    reason: string,
    request: { id: string; intent: string },
  ) {
    const forbidden = !user.id.trim() || !user.grants.includes("view") ||
      !user.grants.includes("decision");
    return this.q.auditedCommand(user.id, "delivery-retry", issue, (reject) => {
      if (this.q.mode() === "emergency") return reject("emergency");
      if (
        !source || !reason.trim() ||
        /[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u.test(reason)
      ) return false;
      if (this.q.revision(issue) !== revision) return reject("stale");
      for (const { item, id, generation, context } of this.entries(issue)) {
        if (item.source !== source) continue;
        if (!this.q.outbox.retry(id)) return false;
        const decision = this.db.prepare(
          "INSERT INTO delivery_reviews VALUES(?,?,?,?,?,?)",
        ).run(
          id,
          generation,
          source,
          user.id,
          request.id,
          reason.trim(),
        );
        ensure(decision.changes === 1);
        const observation = this.db.prepare(
          "INSERT INTO delivery_review_context VALUES(?,?)",
        ).run(
          source,
          JSON.stringify(context),
        );
        ensure(observation.changes === 1);
        return true;
      }
      return reject("stale");
    }, { ...request, forbidden });
  }
}
function ensure(valid: unknown): asserts valid {
  if (!valid) throw Error("Unconfirmed delivery decision");
}

// Detached copy only. The dispatch may already have finished or advanced
// through several retry generations. Validate the original operation against
// the state observed at approval, without treating approval as a receipt.
export function inspectDeliveryReviews(db: DatabaseSync) {
  const applied = db.prepare(
    "SELECT count(*) n FROM dashboard_commands WHERE action='delivery-retry' AND reason='applied'",
  ).get()?.n;
  const audit = db.prepare(
    "SELECT count(*) n FROM audit WHERE action='delivery-retry' AND allowed=1 AND reason='applied'",
  ).get()?.n;
  ensure(audit === applied);
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('delivery_reviews','delivery_review_context')",
  ).all();
  if (tables.length < 2) {
    ensure(applied === 0 && tables.length === 0);
    return null;
  }
  const count = db.prepare("SELECT count(*) n FROM delivery_reviews").get()?.n;
  ensure(
    count === applied &&
      count ===
        db.prepare("SELECT count(*) n FROM delivery_review_context").get()?.n,
  );
  // Multiple generations may have identical audit state. Match multiplicity.
  const unmatched = new Map<string, number>();
  for (
    const row of db.prepare(
      "SELECT actor,before,after FROM audit WHERE action='delivery-retry' AND allowed=1 AND reason='applied'",
    ).iterate()
  ) {
    ensure(typeof row.before === "string" && row.before === row.after);
    const { issue, stage } = JSON.parse(row.before);
    const key = JSON.stringify([row.actor, issue, stage]);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  let verified = 0;
  for (
    const row of db.prepare(
      `SELECT r.actor,r.generation,r.source,r.reason,c.observed,d.intent,o.id,o.issue,o.payload content,o.target,o.event,o.generation current
 FROM delivery_reviews r JOIN delivery_review_context c USING(source)
 JOIN dashboard_commands d ON d.id=r.command AND d.actor=r.actor AND d.action='delivery-retry' AND d.reason='applied'
 JOIN operations o ON o.id=r.operation`,
    ).iterate()
  ) {
    ensure(
      typeof row.generation === "number" &&
        Number.isSafeInteger(row.generation) && row.generation >= 0 &&
        typeof row.current === "number" && Number.isSafeInteger(row.current) &&
        row.current > row.generation &&
        typeof row.observed === "string" && typeof row.reason === "string" &&
        row.reason.trim() && typeof row.intent === "string",
    );
    const context = JSON.parse(row.observed);
    ensure(
      Array.isArray(context) && context.length === 7 &&
        Number.isSafeInteger(context[0]) && context[0] >= 3 &&
        fingerprint(row, row.generation, context) === row.source,
    );
    const reason = createHash("sha256").update(row.reason).digest("hex");
    ensure(
      row.intent ===
        JSON.stringify([{
          action: "decision",
          issue: row.issue,
          redeliver: row.source,
          reason,
        }, context[2]]),
    );
    const key = JSON.stringify([row.actor, row.issue, context[4]]);
    const remaining = unmatched.get(key);
    ensure(remaining);
    unmatched.set(key, remaining - 1);
    verified++;
  }
  ensure(verified === count);
  return verified;
}
