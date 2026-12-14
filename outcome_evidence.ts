import type { DatabaseSync } from "node:sqlite";
import type { Plan, Report } from "./actions.ts";
import { timestamp } from "./github_intake.ts";

// Capture the live job, queue mode and last reviewed result in the closing
// transaction. Current job state may refer to a different repair after reopen.
// The authority receipt and the independent review must survive intact.
const capture = (scope: string) => `
  INSERT OR IGNORE INTO outcome_merges
    (event_id,issue,revision,mode_revision,review_id,attempt,run,sha,proof,confirmation)
  SELECT h.id,j.issue,
    (SELECT max(id) FROM history WHERE issue=j.issue AND id<h.id),
    m.revision,r.id,j.attempt,j.expected,j.sha,
    CASE WHEN json_valid(r.detail) THEN json_extract(r.detail,'$.evidence.provenance') END,
    CASE WHEN json_valid(h.detail) THEN json_extract(h.detail,'$.confirmation') END
  FROM history h JOIN jobs j ON j.issue=h.issue
    JOIN mode_revision m ON m.id=1
    JOIN history r ON r.id=(SELECT max(id) FROM history
      WHERE issue=h.issue AND id<h.id AND event='result')
  WHERE h.event='closed' AND j.stage='closed' AND j.hold IS NULL
    AND j.reason='merged and verified' AND (SELECT mode FROM settings WHERE id=1)='running'
    AND ${scope}`;

// Called in the outcome schema migration. An old receipt can be recovered
// only while both the specific closed attempt and mode generation still
// match. Never reconstruct historical generations from a later job.
export function installMergeEvidence(db: DatabaseSync) {
  const existing = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='outcome_merges'",
  ).get();
  db.exec(`CREATE TABLE IF NOT EXISTS outcome_merges(
    event_id INTEGER PRIMARY KEY,issue INTEGER NOT NULL,revision INTEGER NOT NULL,
    mode_revision INTEGER NOT NULL,review_id INTEGER NOT NULL UNIQUE,attempt INTEGER NOT NULL,
    run TEXT NOT NULL,sha TEXT NOT NULL,proof TEXT NOT NULL,confirmation TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS capture_outcome_merge AFTER INSERT ON history
    WHEN NEW.event='closed'
    BEGIN ${capture("h.id=NEW.id")}; END;`);
  if (!existing) {
    db.exec(
      capture(
        `h.id=(SELECT max(id) FROM history WHERE issue=j.issue AND event='closed')
      AND CASE WHEN json_valid(h.detail) THEN
        json_extract(h.detail,'$.confirmation.modeRevision')=m.revision END`,
      ),
    );
  }
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const alias = (v: unknown) =>
  typeof v === "string" && /^[\w.:-]{1,128}$/.test(v);
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const digest = (v: unknown) =>
  typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);

// Check the persisted, measured evidence against the pinned plan. This is a
// read-only consistency check. It cannot promote a pending QA result.
function complete(
  p: Plan,
  checks: Report["checks"],
  artifacts: Report["artifacts"],
) {
  if (
    p.enabled !== true || !positive(p.runId) || !positive(p.attempt) ||
    !Array.isArray(p.required) || !p.required.length ||
    new Set(p.required).size !== p.required.length ||
    !Array.isArray(checks) || checks.length !== p.required.length ||
    !Array.isArray(p.cases) || !p.cases.length ||
    !Array.isArray(artifacts) || artifacts.length !== p.cases.length
  ) return false;
  const byName = new Map(checks.map((c) => [c.name, c]));
  return p.required.every((name) => {
    const pin = p.checkRuns?.[name], c = byName.get(name);
    return name.trim() && pin && positive(pin.runId) && positive(pin.attempt) &&
      c?.status === "passed" && c.sha === p.sha &&
      c.runId === pin.runId && c.attempt === pin.attempt;
  }) && p.cases.every((item, index) => {
    const a = artifacts[index];
    return a.status === "passed" && a.os === item.os && a.name === item.name &&
      positive(a.id) && digest(a.digest) && a.digest === a.actualDigest &&
      a.sha === p.sha && a.runId === p.runId && a.attempt === p.attempt &&
      a.version === p.version && a.build === p.build;
  });
}

function verifiedAt(row: Record<string, unknown>) {
  const c = JSON.parse(String(row.confirmation));
  const r = JSON.parse(String(row.result));
  const { plan, provenance: proof, checks, artifacts } = r.evidence;
  const index = (n: number) =>
    Number.isSafeInteger(n) && n >= 0 && n < plan.cases.length;
  if (
    !positive(c.revision) || c.revision !== row.revision ||
    !Number.isSafeInteger(c.modeRevision) || c.modeRevision < 0 ||
    c.modeRevision !== row.mode_revision || !positive(c.pr) ||
    c.pr !== proof.pr ||
    c.run !== row.run || !alias(c.authority) || !sha(c.commit) ||
    !Array.isArray(c.parents) || c.parents.length !== 2 ||
    !sha(proof.base) || c.parents[0] !== proof.base || proof.base === row.sha ||
    !sha(row.sha) || c.parents[1] !== row.sha || !timestamp(c.mergedAt) ||
    Date.parse(c.mergedAt) > Date.now() ||
    r.run !== row.run || r.sha !== row.sha || r.stage !== "review" ||
    r.mode !== "enforce" || r.qa !== "passed" || r.ci !== "passed" ||
    r.evidenceVerified !== true || r.regressionVerified !== true ||
    r.reviewClear !== true ||
    proof.conclusion !== "passed" || !digest(proof.context) ||
    !digest(proof.diff) ||
    !alias(proof.review) || !alias(proof.verification) ||
    proof.review === proof.verification ||
    !alias(proof.reviewer) || !alias(proof.verifier) ||
    !Array.isArray(proof.implementers) || !proof.implementers.length ||
    !proof.implementers.every(alias) ||
    proof.implementers.includes(proof.reviewer) ||
    proof.implementers.includes(proof.verifier) ||
    !Array.isArray(proof.criteria) || !proof.criteria.length ||
    proof.criteria.length !== row.criteria || !proof.criteria.every(index) ||
    !index(proof.regression) || plan.sha !== row.sha ||
    plan.runId + "/" + plan.attempt !== row.run ||
    !complete(plan, checks, artifacts)
  ) return;
  return Date.parse(c.mergedAt) / 1000;
}

export const visible = "j.hold IS NOT 'security' AND g.pending IS NOT 1";

export function confirmedFixes(db: DatabaseSync, ids?: number[]) {
  const result = new Map<number, number>();
  if (ids?.length === 0) return result;
  const rows = db.prepare(
    `SELECT m.event_id,m.revision,m.mode_revision,m.sha,m.run,
    m.confirmation,r.detail AS result,
    CASE WHEN json_valid(b.record) THEN json_array_length(b.record,'$.criteria') END AS criteria
    FROM outcome_merges m JOIN jobs j ON j.issue=m.issue
    LEFT JOIN github_intake g ON g.issue=j.issue
    JOIN history h ON h.id=m.event_id AND h.issue=m.issue AND h.event='closed'
    JOIN history r ON r.id=m.review_id AND r.issue=m.issue AND r.event='result'
    JOIN plans p ON p.issue=m.issue AND p.run=m.run
    JOIN case_records b ON b.issue=m.issue AND b.attempt=m.attempt AND b.kind='baseline'
    JOIN case_records a ON a.issue=m.issue AND a.attempt=m.attempt AND a.kind='proposal'
    WHERE ${visible} ${
      ids ? "AND m.event_id IN (SELECT value FROM json_each(?))" : ""
    }
    AND m.revision=(SELECT max(id) FROM history WHERE issue=m.issue AND id<h.id)
    AND m.review_id=(SELECT max(id) FROM history WHERE issue=m.issue AND id<h.id AND event='result')
    AND CASE WHEN json_valid(h.detail) THEN json_extract(h.detail,'$.kind')='merged'
      AND json_extract(h.detail,'$.sha')=m.sha
      AND json_extract(h.detail,'$.confirmation')=m.confirmation END
    AND CASE WHEN json_valid(r.detail) THEN json_extract(r.detail,'$.evidence.provenance')=m.proof
      AND json_extract(r.detail,'$.evidence.plan')=p.plan END
    AND CASE WHEN json_valid(b.record) THEN json_type(b.record,'$.reproduced')='true' END
    AND CASE WHEN json_valid(a.record) THEN json_extract(a.record,'$.sha')=m.sha
      AND length(trim(json_extract(a.record,'$.regression')))>0 END`,
  );
  for (const row of rows.iterate(...ids ? [JSON.stringify(ids)] : [])) {
    try {
      const at = verifiedAt(row);
      if (at !== undefined) result.set(Number(row.event_id), at);
    } catch {
      // Incomplete or malformed historical evidence is not a verified repair.
    }
  }
  return result;
}
