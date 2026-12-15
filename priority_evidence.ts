import type { DatabaseSync } from "node:sqlite";
import { priorityModel } from "./priority_model.ts";
import { receivedSeconds } from "./metrics.ts";

function verify(v: unknown): asserts v {
  if (!v) throw Error("Priority decision cannot be verified");
}
function reader(db: DatabaseSync) {
  const definitions = new Map<string, ReturnType<typeof priorityModel>>();
  const policy = db.prepare(
    "SELECT definition FROM priority_models WHERE policy=?",
  );
  return (row: Record<string, unknown>) => {
    verify(typeof row.decision === "string" && typeof row.policy === "string");
    let model = definitions.get(row.policy);
    if (!model) {
      const text = policy.get(row.policy)?.definition;
      verify(typeof text === "string");
      model = priorityModel(JSON.parse(text));
      verify(model.digest === row.policy && model.definition === text);
      definitions.set(row.policy, model);
    }
    const d = JSON.parse(row.decision);
    verify(
      d.policy === row.policy && d.authority === row.authority &&
        d.issue === row.issue && d.record === row.record && d.record > 0 &&
        typeof d.authority === "string" &&
        /^[\w.:-]{1,128}$/.test(d.authority) &&
        [
          d.issue,
          d.record,
          d.assessed,
          d.expires,
          d.intakeRevision,
          d.modeRevision,
          d.revision,
          d.previous,
        ].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        d.issue > 0 && d.previous <= 4 && d.revision > 0 &&
        d.revision === row.before_id && d.expires > d.assessed &&
        d.assessed <= 8640000000000000 &&
        d.factors.ageSeconds ===
          Math.floor(d.assessed / 1000) - receivedSeconds(row.ts, row.detail),
    );
    const result = model.evaluate(d.factors);
    verify(
      d.priority === result.priority && result.score === d.score &&
        JSON.stringify(d.points) === JSON.stringify(result.points),
    );
    const changed = d.previous !== result.priority;
    if (changed) {
      verify(
        row.event === "priority" && row.result_revision === row.after_id &&
          Number(row.result_revision) > d.revision &&
          row.change ===
            JSON.stringify({
              priority: d.priority,
              reason: row.decision,
              source: "agent",
            }),
      );
    } else verify(row.result_revision === d.revision);
    return {
      priority: result.priority,
      points: result.points,
      score: result.score,
      assessed: d.assessed as number,
      changed,
    };
  };
}
const projection =
  `SELECT r.*,h.ts,h.detail,b.id before_id,a.id after_id,a.detail AS change,a.event
 FROM priority_reviews r
 LEFT JOIN history h ON h.id=(SELECT min(id) FROM history WHERE issue=r.issue AND event IN ('opened','backlog') HAVING count(*)=1)
 LEFT JOIN history b ON b.issue=r.issue AND b.id=CASE WHEN json_valid(r.decision) THEN json_extract(r.decision,'$.revision') END
 LEFT JOIN history a ON a.issue=r.issue AND a.id=r.result_revision`;

export function inspectPriorities(db: DatabaseSync) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('priority_reviews','priority_models')",
  ).all();
  if (!tables.length) return null;
  verify(tables.length === 2);
  const read = reader(db);
  let checked = 0, changed = 0;
  const receipts = new Map<string, Set<string>>();
  const last = new Map<number, { revision: number; priority: number }>();
  const history = new Set<number>();
  for (const row of db.prepare(projection).iterate()) {
    const result = read(row);
    const issue = Number(row.issue), revision = Number(row.result_revision);
    if (result.changed) {
      verify(
        typeof row.change === "string" && !history.has(revision) &&
          !receipts.has(row.change),
      );
      history.add(revision);
      receipts.set(row.change, new Set(["jira", "confluence", "discord"]));
      changed++;
    }
    if ((last.get(issue)?.revision ?? 0) < revision) {
      last.set(issue, { revision, priority: result.priority });
    }
    checked++;
  }
  verify(
    !db.prepare(
      "SELECT 1 FROM priority_models m WHERE NOT EXISTS(SELECT 1 FROM priority_reviews r WHERE r.policy=m.policy)",
    ).get(),
  );
  // Local ranking and the three publication reservations are one decision.
  // A later manual override changes jobs.manual, not the stored automatic score.
  // An older queue may also have explicitly applied decisions without a model.
  for (
    const row of db.prepare(
      "SELECT issue,id,detail FROM history WHERE event='priority' ORDER BY id",
    ).iterate()
  ) {
    const action = JSON.parse(String(row.detail));
    if (action.source !== "agent") continue;
    let evidence;
    try {
      evidence = JSON.parse(action.reason);
    } catch { /* Older decisions have free-form reasons. */ }
    const issue = Number(row.issue), revision = Number(row.id);
    if (evidence?.policy !== undefined && evidence?.record !== undefined) {
      verify(history.delete(revision));
    }
    if (last.has(issue) && last.get(issue)!.revision < revision) {
      last.set(issue, { revision, priority: action.priority });
    }
  }
  verify(!history.size);
  for (const row of db.prepare("SELECT issue,priority FROM jobs").iterate()) {
    const issue = Number(row.issue);
    if (!last.has(issue)) continue;
    verify(last.get(issue)!.priority === row.priority);
    last.delete(issue);
  }
  verify(!last.size);
  for (
    const row of db.prepare(
      "SELECT issue,target,payload FROM operations WHERE event='priority'",
    ).iterate()
  ) {
    const { job, detail } = JSON.parse(String(row.payload));
    const pending = receipts.get(detail);
    if (!pending) continue;
    const decision = JSON.parse(detail);
    verify(
      pending.delete(String(row.target)) && job.issue === row.issue &&
        job.issue === JSON.parse(decision.reason).issue &&
        job.priority === decision.priority && job.manual === null,
    );
  }
  for (const pending of receipts.values()) verify(!pending.size);
  return { checked, changed };
}

type Display = ReturnType<ReturnType<typeof reader>>;
export function priorityBreakdown(db: DatabaseSync) {
  const items = new Map<number, Display | null>();
  try {
    const read = reader(db);
    for (
      const row of db.prepare(
        projection + `
 JOIN jobs j ON j.issue=r.issue LEFT JOIN github_intake g ON g.issue=r.issue
 WHERE j.stage='queued' AND j.manual IS NULL AND j.hold IS NULL AND g.pending IS NOT 1
 AND r.rowid=(SELECT max(rowid) FROM priority_reviews WHERE issue=j.issue)
 AND r.result_revision=(SELECT max(id) FROM history WHERE issue=j.issue)`,
      ).iterate()
    ) {
      try {
        items.set(Number(row.issue), read(row));
      } catch {
        items.set(Number(row.issue), null);
      }
    }
  } catch {
    return new Map<number, Display | null>();
  }
  return items;
}
