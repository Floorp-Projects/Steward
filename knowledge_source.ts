import type { DatabaseSync } from "node:sqlite";
import type { Operation } from "./outbox.ts";

// Read the immutable reservation, original note and audit entry together.
// No publication authority is inferred from the local author or status.
export function knowledgeSource(db: DatabaseSync, serial: number) {
  const row = db.prepare(
    `SELECT o.id,o.issue,o.event,o.target,o.payload,o.tries,o.generation,o.receipt,o.error,o.withdrawn,
    k.id AS knowledgeId,k.feature,k.status,k.source,k.actor,k.summary
    FROM operations o JOIN knowledge k ON k.id=json_extract(o.payload,'$.knowledgeId') AND k.issue=o.issue
    WHERE o.id=? AND o.target='confluence' AND o.event='knowledge'
    AND 1=(SELECT count(*) FROM history h WHERE h.issue=o.issue AND h.event='knowledge'
      AND h.detail=json_object('knowledgeId',k.id,'status',k.status))`,
  ).get(serial);
  if (!row) return;
  const { knowledgeId, issue, feature, status, source, actor, summary } = row;
  if (
    row.payload !==
      JSON.stringify({
        knowledgeId,
        issue,
        feature,
        status,
        source,
        actor,
        summary,
      })
  ) return;
  const op: Operation = {
    id: serial,
    issue: Number(issue),
    target: "confluence",
    event: "knowledge",
    payload: row.payload,
    tries: Number(row.tries),
    generation: Number(row.generation),
    uncertain: row.error === "delivery uncertain",
  };
  return {
    op,
    receipt: row.receipt,
    withdrawn: row.withdrawn,
    error: row.error,
  };
}
