import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "./controls.ts";
import type { Queue } from "./queue.ts";
import {
  deliveryEvents,
  type DeliveryException,
  serviceNames,
} from "./ui/delivery_types.ts";

// Reset only a negative delivery result. A new budget is not permission
// to publish: the normal service dispatcher still owns every preflight.
export class DeliveryReviews {
  constructor(private q: Queue, private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS delivery_reviews(
 operation INTEGER NOT NULL,generation INTEGER NOT NULL,source TEXT NOT NULL,
 actor TEXT NOT NULL,command TEXT NOT NULL,reason TEXT NOT NULL,
 PRIMARY KEY(operation,generation),UNIQUE(actor,command))`);
  }
  private *entries(issue?: number) {
    const mode = this.q.mode(), epoch = this.q.modeRevision();
    const rows = this.db.prepare(
      `SELECT o.id,o.issue,o.target,o.event,o.tries,o.generation,o.withdrawn,
 o.error IS 'not sent' AS absent,
 CASE WHEN o.error='not sent' AND o.withdrawn=0 THEN o.payload END AS content,
 j.stage,j.attempt,j.hold,g.revision AS intake,
 coalesce((SELECT max(h.id) FROM history h WHERE h.issue=o.issue),0) AS revision
 FROM operations o JOIN jobs j ON j.issue=o.issue LEFT JOIN github_intake g ON g.issue=j.issue
 WHERE o.receipt IS NULL AND o.tries>0 AND (o.error IS NOT 'not sent' OR (o.withdrawn=0 AND o.tries>=3))
 AND j.hold IS NOT 'security' AND g.pending IS NOT 1
 ${issue === undefined ? "" : "AND o.issue=?"} ORDER BY o.id`,
    ).iterate(...issue === undefined ? [] : [issue]);
    for (const row of rows) {
      const { target, event, tries, generation, id } = row;
      if (typeof target !== "string" || !Object.hasOwn(serviceNames, target)) {
        continue;
      }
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
        item.source = createHash("sha256").update(
          JSON.stringify([
            "delivery",
            id,
            item.issue,
            target,
            event,
            row.content,
            tries,
            generation,
            epoch,
            item.revision,
            row.intake,
            row.stage,
            row.attempt,
            row.hold,
          ]),
        ).digest("hex");
      }
      yield { item, id: Number(id), generation: Number(generation) };
    }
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
      for (const { item, id, generation } of this.entries(issue)) {
        if (item.source !== source) continue;
        if (!this.q.outbox.retry(id)) return false;
        this.db.prepare("INSERT INTO delivery_reviews VALUES(?,?,?,?,?,?)").run(
          id,
          generation,
          source,
          user.id,
          request.id,
          reason.trim(),
        );
        return true;
      }
      return reject("stale");
    }, { ...request, forbidden });
  }
}
