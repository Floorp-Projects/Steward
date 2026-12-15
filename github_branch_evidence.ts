import type { PublishedDraft } from "./github_publication_store.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BranchIntent } from "./github_branch.ts";
import type { Publication } from "./github_pull_request.ts";
import { timestamp } from "./github_time.ts";
import { REPO } from "./queue.ts";

export function previous(
  doc: Pick<Publication, "base" | "issue" | "previousReceipt">,
  id: number,
) {
  if (doc.previousReceipt === null) return null;
  const r = JSON.parse(doc.previousReceipt);
  if (
    r.repo !== REPO || r.issue !== doc.issue || r.base !== doc.base ||
    r.head !== "steward/" + doc.issue ||
    !Number.isSafeInteger(r.number) || r.number < 1 ||
    !Number.isSafeInteger(r.id) || r.id < 1 || r.id >= id ||
    typeof r.sha !== "string" || !/^[a-f0-9]{40}$/.test(r.sha) ||
    typeof r.digest !== "string" || !/^[a-f0-9]{64}$/.test(r.digest)
  ) throw Error("Invalid prior receipt");
  return r.sha as string;
}

export function priorMatches(db: DatabaseSync, intent: BranchIntent) {
  if (previous(intent, intent.operation) !== intent.expected) return false;
  if (intent.previousReceipt !== null) {
    const prior = JSON.parse(intent.previousReceipt);
    const row = db.prepare(
      `SELECT w.intent,o.payload,o.generation,o.tries FROM operations o JOIN github_publication_writes w
        ON o.id=w.operation AND o.generation=w.generation AND o.tries=w.tries
        WHERE o.issue=? AND o.id=? AND o.receipt=? AND o.target='github' AND o.event='qa'`,
    )
      .get(intent.issue, prior.id, intent.previousReceipt);
    if (!row) return false;
    const saved = JSON.parse(String(row.intent));
    if (
      !validDraft(
        saved,
        prior.id,
        intent.issue,
        JSON.parse(String(row.payload))?.job?.sha,
      ) ||
      saved.botId !== intent.botId || saved.sha !== intent.expected ||
      (prior.draftBinding !== undefined &&
        prior.draftBinding !==
          draftBinding(saved, Number(row.generation), Number(row.tries))) ||
      saved.head !== intent.head ||
      saved.repo !== intent.repo ||
      saved.base !== intent.base || saved.digest !== prior.digest ||
      saved.number !== prior.number
    ) return false;
  }

  return true;
}

export function validBranchKey(i: BranchIntent, retry?: boolean) {
  const prefix = "Floorp/branch/" + i.issue + "/" + i.operation;
  if (i.key === prefix) return retry !== true;
  return retry !== false && typeof i.key === "string" &&
    i.key.startsWith(prefix + "/") &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
      .test(i.key.slice(prefix.length + 1));
}

export function validFence(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
}

// Inspect the original operation, not today's job, which may already have advanced.
function readHistory(db: DatabaseSync, operation: number) {
  const op = db.prepare(
    "SELECT issue,payload,receipt FROM operations WHERE target='github' AND event='qa' AND id=?",
  ).get(operation);
  if (!op || !Number.isSafeInteger(operation) || operation < 1) {
    throw Error("Missing branch operation");
  }
  const issue = Number(op.issue);
  const sha = JSON.parse(String(op.payload)).job.sha;
  const hash = createHash("sha256").update(
    JSON.stringify([operation, issue, op.payload]),
  );
  const seen = new Set<string>();
  let bot: number | undefined, origin: string | undefined;
  function decode(row: Record<string, unknown>) {
    const i: BranchIntent = JSON.parse(String(row.intent));
    if (
      row.issue !== issue || i.issue !== issue || i.operation !== operation ||
      !Number.isSafeInteger(issue) || issue < 1 || i.repo !== REPO ||
      i.head !== "steward/" + issue ||
      typeof i.base !== "string" ||
      !/^[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*$/.test(i.base) ||
      i.base === i.head ||
      !timestamp(i.issueUpdatedAt) || !Number.isSafeInteger(i.botId) ||
      i.botId <= 0 ||
      (bot !== undefined && (bot !== i.botId || origin !== i.authority)) ||
      (i.authority !== undefined &&
        (!i.authority.startsWith("https://") ||
          new URL(i.authority).origin !== i.authority)) ||
      typeof i.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(i.digest) ||
      typeof i.sha !== "string" || !/^[a-f0-9]{40}$/.test(i.sha) ||
      i.sha !== sha ||
      typeof i.baseSha !== "string" || !/^[a-f0-9]{40}$/.test(i.baseSha) ||
      i.sha === i.baseSha ||
      !priorMatches(db, i) || seen.has(i.key) ||
      !validBranchKey(i, seen.size > 0)
    ) throw Error("Conflicting branch reservation");
    bot = i.botId;
    origin = i.authority;
    return i;
  }
  for (
    const r of db.prepare(
      "SELECT * FROM github_branch_rejections WHERE operation=? ORDER BY seq",
    ).iterate(operation)
  ) {
    const i = decode(r);
    if (r.dispatch !== i.key || !validFence(r.fence)) {
      throw Error("Unverified branch rejection");
    }
    hash.update(JSON.stringify([r.seq, r.fence, r.intent]));
    seen.add(i.key);
  }
  const row = db.prepare("SELECT * FROM github_branch_writes WHERE operation=?")
    .get(operation);
  if (row && row.confirmed !== 0 && row.confirmed !== 1) {
    throw Error("Invalid branch outcome");
  }
  if (op.receipt !== null && row?.confirmed !== 1) {
    throw Error("Missing branch confirmation");
  }
  return {
    issue,
    state: row ? row.confirmed === 1 ? "confirmed" : "pending" : "rejected",
    digest: hash.update(JSON.stringify([row?.intent, row?.confirmed])).digest(
      "hex",
    ),
    rejections: seen.size,
    confirmed: row?.confirmed === 1,
    intent: row ? decode(row) : undefined,
  };
}

export function branchHistory(db: DatabaseSync, operation: number) {
  const history = readHistory(db, operation);
  const saved = db.prepare(
    "SELECT issue,digest,state FROM github_branch_history WHERE operation=?",
  ).get(operation);
  if (
    saved
      ? (history.issue !== saved.issue || history.digest !== saved.digest ||
        history.state !== saved.state)
      : (history.intent || history.rejections)
  ) {
    throw Error("Incomplete branch history");
  }
  return history;
}

// Never reconstruct evidence from a partially restored ledger. Each change
// must start at a verified history and commit its new digest with the write.
export function recordBranch(
  db: DatabaseSync,
  operation: number,
  write: () => boolean,
) {
  let committed = false;
  db.exec("SAVEPOINT branch_change");
  try {
    branchHistory(db, operation);
    if (!write()) return false;
    const next = readHistory(db, operation);
    if (!next.intent && !next.rejections) throw Error("Empty branch history");
    db.prepare(`INSERT INTO github_branch_history VALUES(?,?,?,?)
    ON CONFLICT(operation) DO UPDATE SET digest=excluded.digest,state=excluded.state`)
      .run(
        operation,
        next.issue,
        next.digest,
        next.state,
      );
    branchHistory(db, operation);
    db.exec("RELEASE branch_change");
    committed = true;
    return true;
  } finally {
    if (!committed && db.isTransaction) {
      db.exec("ROLLBACK TO branch_change; RELEASE branch_change");
    }
  }
}
const branchOperations =
  "SELECT operation FROM github_branch_writes UNION SELECT operation FROM github_branch_rejections UNION SELECT operation FROM github_branch_history";

function matchesDraft(i: BranchIntent, p: PublishedDraft) {
  return p.repo === i.repo && p.botId === i.botId && p.id === i.operation &&
    p.issue === i.issue &&
    p.key === "Floorp/github/" + i.issue + "/" + i.operation &&
    p.head === i.head && p.base === i.base && p.sha === i.sha &&
    p.approvedDigest === i.digest &&
    typeof p.digest === "string" && /^[0-9a-f]{64}$/.test(p.digest) &&
    (i.previousReceipt === null
      ? p.number === null || (Number.isSafeInteger(p.number) && p.number > 0)
      : p.number === JSON.parse(i.previousReceipt).number);
}

// Old installations may have a separately provisioned branch. Once a
// reservation exists, neither disabling the writer nor losing its response
// authorizes switching the approval that backed a PR.
export function publicationBound(
  db: DatabaseSync,
  operation: number,
  p: PublishedDraft,
) {
  if (!hasBranch(db, operation)) return true;
  const history = branchHistory(db, operation);
  return !!history.intent && history.confirmed &&
    matchesDraft(history.intent, p);
}

function hasBranch(db: DatabaseSync, operation: number) {
  return !!db.prepare(`SELECT 1 FROM github_branch_history WHERE operation=?
  UNION ALL SELECT 1 FROM github_branch_writes WHERE operation=?
  UNION ALL SELECT 1 FROM github_branch_rejections WHERE operation=? LIMIT 1`)
    .get(operation, operation, operation);
}

export const publicationTitle = (issue: number) =>
  "Floorp Steward · Proposed fix for #" + issue;

// Detect mismatched restore copies without storing the approval or PR body.
export function draftBinding(
  p: PublishedDraft,
  generation: number,
  tries: number,
) {
  return "sha256:" + createHash("sha256").update(JSON.stringify([
    "draft-v1",
    generation,
    tries,
    p.key,
    p.repo,
    p.issue,
    p.id,
    p.botId,
    p.number,
    p.head,
    p.base,
    p.sha,
    p.title,
    p.digest,
    p.approvedDigest,
  ])).digest("hex");
}

const hasBinding =
  "CASE WHEN json_valid(receipt) THEN json_type(receipt,'$.draftBinding') IS NOT NULL ELSE 0 END";

export function validDraft(
  p: PublishedDraft,
  operation: number,
  issue: number,
  sha: unknown,
) {
  return p.id === operation && p.issue === issue && p.repo === REPO &&
    Number.isSafeInteger(operation) && operation > 0 &&
    Number.isSafeInteger(issue) && issue > 0 &&
    Number.isSafeInteger(p.botId) && p.botId > 0 &&
    p.key === "Floorp/github/" + issue + "/" + operation &&
    p.head === "steward/" + issue && p.title === publicationTitle(issue) &&
    typeof p.base === "string" && p.base !== p.head &&
    /^[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*$/.test(p.base) &&
    typeof sha === "string" && p.sha === sha && /^[a-f0-9]{40}$/.test(sha) &&
    typeof p.approvedDigest === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(p.approvedDigest) &&
    typeof p.digest === "string" && /^[a-f0-9]{64}$/.test(p.digest) &&
    (p.number === null || (Number.isSafeInteger(p.number) && p.number > 0));
}

function inspectPublications(
  db: DatabaseSync,
  operation: number,
  history?: ReturnType<typeof branchHistory>,
) {
  const op = db.prepare(
    "SELECT issue,generation,tries,receipt,payload FROM operations WHERE id=? AND target='github' AND event='qa'",
  ).get(operation);
  if (!op) throw Error("Missing draft operation");
  const sha = JSON.parse(String(op.payload)).job.sha;
  let matched: PublishedDraft | null = null;
  for (
    const row of db.prepare(
      "SELECT * FROM github_publication_writes WHERE operation=?",
    ).iterate(operation)
  ) {
    const p: PublishedDraft = JSON.parse(String(row.intent));
    if (
      !validDraft(p, operation, Number(op.issue), sha) ||
      (history &&
        (!history.confirmed || !history.intent ||
          !matchesDraft(history.intent, p)))
    ) throw Error("Draft approval mismatch");
    if (
      row.generation !== op.generation || row.tries !== op.tries ||
      op.receipt === null
    ) continue;
    const receipt = JSON.parse(String(op.receipt));
    if (
      receipt.repo !== p.repo || receipt.id !== p.id ||
      receipt.issue !== p.issue || receipt.sha !== p.sha ||
      receipt.base !== p.base || receipt.head !== p.head ||
      receipt.digest !== p.digest ||
      (receipt.draftBinding !== undefined &&
        receipt.draftBinding !==
          draftBinding(p, Number(row.generation), Number(row.tries))) ||
      !Number.isSafeInteger(receipt.number) || receipt.number < 1 ||
      receipt.number !== p.number
    ) throw Error("Draft receipt mismatch");
    matched = p;
  }
  if (op.receipt !== null && !matched) throw Error("Missing draft reservation");
  return matched;
}

// Undefined is reserved for legacy operations without either writer ledger.
// A damaged or unacknowledged managed publication must never fall back to QA history.
export function managedPublication(
  db: DatabaseSync,
  issue: number,
  sha: string,
) {
  const op = db.prepare(
    `SELECT id,withdrawn,${hasBinding} bound FROM operations WHERE issue=? AND target='github' AND event='qa' ORDER BY id DESC LIMIT 1`,
  ).get(issue);
  if (!op) return undefined;
  const id = Number(op.id);
  const branched = hasBranch(db, id);
  if (
    !op.bound && !branched &&
    !db.prepare(
      "SELECT 1 FROM github_publication_writes WHERE operation=? LIMIT 1",
    ).get(id)
  ) return undefined;
  try {
    if (op.withdrawn !== 0) {
      return null;
    }
    const draft = inspectPublications(
      db,
      id,
      branched ? branchHistory(db, id) : undefined,
    );
    return draft?.sha === sha ? draft.number : null;
  } catch {
    return null;
  }
}

export function inspectBranches(db: DatabaseSync) {
  const counts = { pending: 0, confirmed: 0, rejected: 0 };
  // A pre-provisioned branch still has a durable PR write ledger.
  for (
    const row of db.prepare(
      `SELECT DISTINCT operation FROM github_publication_writes
    UNION SELECT id FROM operations WHERE target='github' AND event='qa' AND ${hasBinding}
    EXCEPT SELECT operation FROM (${branchOperations})`,
    ).iterate()
  ) {
    inspectPublications(db, Number(row.operation));
  }
  for (
    const row of db.prepare(
      branchOperations,
    ).iterate()
  ) {
    const history = branchHistory(db, Number(row.operation));
    inspectPublications(db, Number(row.operation), history);
    counts.rejected += history.rejections;
    if (history.intent) counts[history.confirmed ? "confirmed" : "pending"]++;
  }
  return counts;
}
