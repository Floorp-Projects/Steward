import type { DatabaseSync } from "node:sqlite";
import type {
  OpeningDecision,
  OpeningOptions,
  OpeningSubject,
} from "./github_openings.ts";
import type { ClassificationRef } from "./github_opening_store.ts";
import { readReviewedIssue } from "./github_reader.ts";
import { REPO } from "./queue.ts";

// Dedicated reviewer database. Persist only identity, digest and decision.
// Never reuse a receipt to authorize a new attempt or infer "never-started".
export function openingJournal(
  db: DatabaseSync,
  authority: string,
  request: typeof fetch,
  evaluate: (
    subject: Readonly<OpeningSubject>,
    digest: string,
    signal: AbortSignal,
  ) => Promise<OpeningDecision["verdict"]>,
): Pick<OpeningOptions, "authority" | "classify" | "lookup" | "reportFormat"> {
  if (!authority.trim()) throw Error("Missing authority");
  db.exec(`CREATE TABLE IF NOT EXISTS opening_decisions (
id INTEGER PRIMARY KEY AUTOINCREMENT, authority TEXT NOT NULL,
subject TEXT NOT NULL,digest TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('normal','security','unknown')),
UNIQUE(authority,subject,digest,verdict));
CREATE TABLE IF NOT EXISTS opening_receipts (
authority TEXT NOT NULL,reservation TEXT NOT NULL,step INTEGER NOT NULL CHECK(step IN (1,2)),
decision INTEGER NOT NULL REFERENCES opening_decisions(id),
PRIMARY KEY(authority,reservation,step));`);
  function key(s: OpeningSubject) {
    return JSON.stringify([
      s.repo,
      s.issue,
      s.revision,
      s.state,
      s.author,
      s.updatedAt,
      s.assigned,
    ]);
  }
  function receipt(s: OpeningSubject, ref: ClassificationRef) {
    const r = db.prepare(
      `SELECT d.id,d.subject,d.digest,d.verdict FROM opening_receipts r
JOIN opening_decisions d ON d.id=r.decision AND d.authority=r.authority
WHERE r.authority=? AND r.reservation=? AND r.step=?`,
    ).get(authority, ref.reservation, ref.step);
    if (!r || r.subject !== key(s)) return null;
    return {
      ...s,
      authority,
      record: Number(r.id),
      contentDigest: String(r.digest),
      verdict: r.verdict as OpeningDecision["verdict"],
    };
  }
  return {
    authority,
    reportFormat: "manual-v1",
    async classify(s, signal, ref) {
      signal.throwIfAborted();
      if (
        s.repo !== REPO || s.state !== "open" || s.author !== "User" ||
        s.assigned
      ) return null;
      const { state, contentDigest } = await readReviewedIssue(
        s.issue,
        signal,
        request,
      );
      if (
        state.state !== s.state || state.issue !== s.issue ||
        state.updatedAt !== s.updatedAt || state.assigned !== s.assigned ||
        state.author !== s.author
      ) return null;
      signal.throwIfAborted();
      const verdict = await evaluate(s, contentDigest, signal);
      signal.throwIfAborted();
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          `INSERT INTO opening_decisions(authority,subject,digest,verdict) VALUES(?,?,?,?)
ON CONFLICT(authority,subject,digest,verdict) DO NOTHING`,
        ).run(authority, key(s), contentDigest, verdict);
        db.prepare(
          `INSERT INTO opening_receipts(authority,reservation,step,decision)
SELECT authority,?,?,id FROM opening_decisions WHERE authority=? AND subject=? AND digest=? AND verdict=?
ON CONFLICT(authority,reservation,step) DO NOTHING`,
        ).run(
          ref.reservation,
          ref.step,
          authority,
          key(s),
          contentDigest,
          verdict,
        );
        const result = receipt(s, ref);
        if (
          !result || result.contentDigest !== contentDigest ||
          result.verdict !== verdict
        ) throw Error("Conflicting classification receipt");
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    lookup(s, signal, ref) {
      signal.throwIfAborted();
      const decision = receipt(s, ref);
      return Promise.resolve(
        decision
          ? { ...ref, authority, state: "decided" as const, decision }
          : null,
      );
    },
  };
}
