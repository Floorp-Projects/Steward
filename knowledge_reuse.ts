import { createHash } from "node:crypto";
import type { Job, Queue } from "./queue.ts";

// A separate review authorizes sharing this exact summary with the assigned
// investigator. Publication approval and a note's status do not confer access.
export type ReuseGrant = {
  originIssue: number;
  issue: number;
  attempt: number;
  actor: number;
  authority: string;
  record: number;
  note: number;
  feature: string;
  source: string;
  summary: string;
  expires: number;
};
export type ReusePolicy = {
  authority: string;
  read: (issue: number, attempt: number, actor: number) => ReuseGrant | null;
};
export type ReuseReference = {
  originIssue: number;
  note: number;
  record: number;
  authority: string;
  digest: string;
  expires: number;
};
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const clean = (v: string, max: number) =>
  typeof v === "string" && !!v.trim() && v.length <= max &&
  !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(v);

export function reuseFor(
  q: Queue,
  job: Job,
  actor: number,
  policy: ReusePolicy,
) {
  const g = structuredClone(policy.read(job.issue, job.attempt, actor));
  if (
    !g || g.issue !== job.issue || g.attempt !== job.attempt ||
    g.actor !== actor ||
    !positive(g.note) || !positive(g.record) || !positive(g.expires) ||
    g.expires <= Date.now() ||
    !clean(g.authority, 100) || g.authority !== policy.authority ||
    !clean(g.feature, 200) || !clean(g.source, 2048) || !clean(g.summary, 2000)
  ) return null;
  const row = q.roles.reusable(g.note);
  if (
    !row || !positive(g.originIssue) || row.issue !== g.originIssue ||
    row.feature !== g.feature || row.source !== g.source ||
    row.summary !== g.summary
  ) return null;
  const {
    originIssue,
    issue,
    attempt,
    authority,
    record,
    note,
    feature,
    source,
    summary,
    expires,
  } = g;
  const digest = createHash("sha256").update(
    JSON.stringify([
      issue,
      attempt,
      actor,
      originIssue,
      authority,
      record,
      note,
      feature,
      source,
      summary,
      expires,
    ]),
  ).digest("hex");
  return {
    reference: { note, originIssue, record, authority, digest, expires },
    context: { feature, summary },
  };
}
