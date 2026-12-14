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
      `SELECT w.intent FROM operations o JOIN github_publication_writes w
        ON o.id=w.operation AND o.generation=w.generation AND o.tries=w.tries
        WHERE o.issue=? AND o.id=? AND o.receipt=? AND o.target='github' AND o.event='qa'`,
    )
      .get(intent.issue, prior.id, intent.previousReceipt);
    if (!row) return false;
    const saved = JSON.parse(String(row.intent));
    if (
      saved.botId !== intent.botId || saved.sha !== intent.expected ||
      saved.head !== intent.head ||
      saved.repo !== intent.repo || saved.issue !== intent.issue ||
      saved.id !== prior.id ||
      saved.base !== intent.base || saved.digest !== prior.digest ||
      (saved.number !== null && saved.number !== prior.number)
    ) return false;
  }

  return true;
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
  const prefix = "Floorp/branch/" + issue + "/" + operation;
  const sha = JSON.parse(String(op.payload)).job.sha;
  const hash = createHash("sha256").update(
    JSON.stringify([operation, issue, op.payload]),
  );
  const seen = new Set<string>();
  let bot: number | undefined;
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
      (bot !== undefined && bot !== i.botId) ||
      typeof i.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(i.digest) ||
      typeof i.sha !== "string" || !/^[a-f0-9]{40}$/.test(i.sha) ||
      i.sha !== sha ||
      typeof i.baseSha !== "string" || !/^[a-f0-9]{40}$/.test(i.baseSha) ||
      i.sha === i.baseSha ||
      !priorMatches(db, i) || typeof i.key !== "string" || seen.has(i.key) ||
      (seen.size === 0 ? i.key !== prefix : !i.key.startsWith(prefix + "/") ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
          .test(i.key.slice(prefix.length + 1)))
    ) throw Error("Conflicting branch reservation");
    bot = i.botId;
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

export function inspectBranches(db: DatabaseSync) {
  const counts = { pending: 0, confirmed: 0, rejected: 0 };
  for (
    const row of db.prepare(
      branchOperations,
    ).iterate()
  ) {
    const history = branchHistory(db, Number(row.operation));
    counts.rejected += history.rejections;
    if (history.intent) counts[history.confirmed ? "confirmed" : "pending"]++;
  }
  return counts;
}
