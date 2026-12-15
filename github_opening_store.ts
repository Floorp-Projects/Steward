import {
  initializeOpeningGuards,
  inspectOpeningGuards,
  replaceOpeningGuard,
} from "./github_opening_guard.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Opening } from "./github_intake.ts";
import type { IssueState } from "./github_reader.ts";

export type ClassificationRef = { reservation: string; step: number };
type Subject = Opening & { author: IssueState["author"] };
type Evidence = {
  authority: string;
  record: number;
  contentDigest: string;
  verdict: "normal" | "security";
};
export type OpeningProof = Omit<Evidence, "verdict"> & {
  reportDigest?: string;
  modeRevision: number;
  reservation: string;
};
type Claim =
  & Opening
  & ClassificationRef
  & {
    authority: string;
    expires: number;
    record: number | null;
    contentDigest: string | null;
  }
  & (
    | { phase: "reading"; author: IssueState["author"] | null }
    | { phase: "checking" | "security"; author: IssueState["author"] }
  );

// There is one reservation per Issue. A timed-out metadata read is safe to
// repeat, but a classifier may have already raised a private concern. Its
// exact request must be accounted for before another normal classification.
export class OpeningStore {
  constructor(
    private db: DatabaseSync,
    private tx: <T>(fn: () => T) => T,
  ) {
    tx(() => {
      if (inspectOpeningGuards(db)) return;
      db.exec(`CREATE TABLE IF NOT EXISTS github_opening_claims(
      issue INTEGER PRIMARY KEY, revision INTEGER NOT NULL,
      updatedAt TEXT NOT NULL, assigned INTEGER NOT NULL, author TEXT,
      authority TEXT NOT NULL, reservation TEXT NOT NULL UNIQUE,
      step INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('reading','checking','security')),
      record INTEGER, contentDigest TEXT);
      CREATE TABLE IF NOT EXISTS github_opening_manual(
        issue INTEGER PRIMARY KEY, revision INTEGER NOT NULL,
        reservation TEXT NOT NULL, step INTEGER NOT NULL)`);
      initializeOpeningGuards(db);
    });
  }
  get(issue: number): Claim | undefined {
    const row = this.db.prepare(
      "SELECT * FROM github_opening_claims WHERE issue=?",
    ).get(issue);
    return row && { ...row, assigned: row.assigned === 1 } as Claim;
  }
  superseded(authority: string, after: number, limit: number) {
    return this.db.prepare(`
      SELECT c.issue,c.reservation,c.step FROM github_opening_claims c
      JOIN github_intake g USING(issue)
      WHERE c.issue>? AND c.phase='checking' AND c.authority=? AND c.expires<=?
        AND g.revision>c.revision AND g.tracked=1 AND g.pending=1
      ORDER BY c.issue LIMIT ?`).all(after, authority, Date.now(), limit).map(
      (row) => ({
        issue: Number(row.issue),
        reservation: String(row.reservation),
        step: Number(row.step),
      }),
    );
  }
  reserve(opening: Opening, authority: string, mode: number, expires: number) {
    return this.tx(() => {
      const now = Date.now();
      if (now >= expires) return;
      const id = crypto.randomUUID();
      const inserted = this.db.prepare(`
        INSERT INTO github_opening_claims
          (issue,revision,updatedAt,assigned,authority,reservation,expires,phase)
        SELECT g.issue,g.revision,g.updatedAt,g.assigned,?,?,?,'reading'
          FROM github_first_openings g JOIN inbox i USING(issue)
          WHERE g.issue=? AND g.revision=? AND g.updatedAt=?
            AND g.assigned=? AND g.assigned=i.assigned AND i.backlog=0
            AND NOT EXISTS (SELECT 1 FROM jobs WHERE issue=g.issue)
            AND NOT EXISTS (SELECT 1 FROM github_opening_manual m
              WHERE m.issue=g.issue AND m.revision<=g.revision)
            AND (SELECT mode FROM settings WHERE id=1)='running'
            AND (SELECT revision FROM mode_revision WHERE id=1)=?
        ON CONFLICT(issue) DO UPDATE SET authority=excluded.authority,
          reservation=excluded.reservation,expires=excluded.expires,
          author=NULL,step=0,record=NULL,contentDigest=NULL
          WHERE phase='reading' AND expires<=?`).run(
        authority,
        id,
        expires,
        opening.issue,
        opening.revision,
        opening.updatedAt,
        Number(opening.assigned),
        mode,
        now,
      );
      if (inserted.changes) return id;
    });
  }
  // Commit the exact external request identity before invoking the provider.
  begin(
    subject: Subject,
    reservation: string,
    mode: number,
  ): ClassificationRef | undefined {
    return this.tx(() => {
      const row = this.db.prepare(`UPDATE github_opening_claims
        SET phase='checking',step=step+1,author=?
        WHERE reservation=? AND phase='reading' AND step<2 AND expires>?
          AND issue=? AND revision=? AND updatedAt=? AND assigned=?
          AND EXISTS (SELECT 1 FROM github_intake WHERE issue=? AND revision=? AND pending=1)
          AND (SELECT mode FROM settings WHERE id=1)='running'
          AND (SELECT revision FROM mode_revision WHERE id=1)=?
        RETURNING step`).get(
        subject.author,
        reservation,
        Date.now(),
        subject.issue,
        subject.revision,
        subject.updatedAt,
        Number(subject.assigned),
        subject.issue,
        subject.revision,
        mode,
      );
      if (!row) return;
      replaceOpeningGuard(this.db, subject.issue, "create");
      return Object.freeze({ reservation, step: Number(row.step) });
    });
  }
  // A definitive unknown ends this revision's automatic review. Record
  // the barrier and retire only the exact outstanding request atomically.
  deferToOperator(ref: ClassificationRef) {
    return this.tx(() => {
      const row = this.db.prepare(`DELETE FROM github_opening_claims
        WHERE reservation=? AND step=? AND phase='checking'
        RETURNING issue,revision`).get(ref.reservation, ref.step);
      if (!row) return false;
      const saved = this.db.prepare(
        `INSERT INTO github_opening_manual(issue,revision,reservation,step)
        VALUES(?,?,?,?)`,
      ).run(row.issue, row.revision, ref.reservation, ref.step);
      if (saved.changes !== 1) throw Error("Missing manual review record");
      replaceOpeningGuard(this.db, Number(row.issue), "replace");
      return true;
    });
  }
  // Even after cancellation retain a valid private finding. A delayed
  // non-private response can only clear the barrier, never publish a job.
  settle(ref: ClassificationRef, evidence: Evidence | null) {
    return this.tx(() => {
      const row = this.db.prepare(`UPDATE github_opening_claims
      SET phase=?,record=?,contentDigest=?
      WHERE reservation=? AND step=? AND phase='checking' RETURNING issue`).get(
        evidence?.verdict === "security" ? "security" : "reading",
        evidence?.record ?? null,
        evidence?.contentDigest ?? null,
        ref.reservation,
        ref.step,
      );
      if (!row) return false;
      replaceOpeningGuard(
        this.db,
        Number(row.issue),
        evidence?.verdict === "security" ? "replace" : "clear",
      );
      return true;
    });
  }
  release(reservation: string) {
    this.tx(() => {
      this.db.prepare(`DELETE FROM github_opening_claims
        WHERE reservation=? AND phase='reading'`).run(reservation);
      this.db.prepare(`UPDATE github_opening_claims SET expires=0
        WHERE reservation=? AND phase='checking'`).run(reservation);
    });
  }
  // Called inside GitHubIntake.confirm's transaction. A manual quarantine
  // always wins. A manual accept cannot race an outstanding classification.
  permits(
    issue: number,
    revision: number,
    verdict: Evidence["verdict"],
    proof?: OpeningProof,
  ) {
    const row = this.get(issue);
    if (!proof) {
      return verdict === "security" || !row ||
        (row.phase === "reading" && row.expires <= Date.now());
    }
    return !!row && row.reservation === proof.reservation &&
      row.revision === revision && row.authority === proof.authority &&
      row.record === proof.record &&
      row.contentDigest === proof.contentDigest &&
      (verdict === "security"
        ? row.phase === "security"
        : row.phase === "reading" && row.step === 2 &&
          row.expires > Date.now());
  }
  finish(issue: number) {
    const manual = this.db.prepare(
      "DELETE FROM github_opening_manual WHERE issue=?",
    ).run(issue);
    const prior = this.get(issue);
    if (
      manual.changes || prior?.phase === "checking" ||
      prior?.phase === "security"
    ) replaceOpeningGuard(this.db, issue, "clear");
    if (!prior) {
      if (
        this.db.prepare("SELECT 1 FROM github_opening_guards WHERE issue=?")
          .get(issue)
      ) {
        throw Error("Unresolved opening guard");
      }
      return;
    }
    // When a later edit requires manual quarantine, keep the private
    // evidence tied to the original revision which actually raised it.
    if (prior.phase === "security") {
      this.db.prepare(`INSERT OR IGNORE INTO github_opening_reviews
        (issue,revision,updatedAt,assigned,authority,record,contentDigest,verdict)
        SELECT issue,revision,updatedAt,assigned,authority,record,contentDigest,'security'
        FROM github_opening_claims WHERE issue=? AND phase='security'`).run(
        issue,
      );
    }
    const removed = this.db.prepare(
      "DELETE FROM github_opening_claims WHERE issue=?",
    ).run(issue);
    if (removed.changes !== 1) throw Error("Unresolved opening claim");
  }
}
