import { CreationHints } from "./creation_hint.ts";
import { reserveDispatch } from "./dispatch_claim.ts";
import { DatabaseSync } from "node:sqlite";
import type { RemoteVersion } from "./tracking_ledger.ts";

export type KnowledgeIntent = {
  key: string;
  serial: number;
  issue: number;
  knowledgeId: number;
  featureHash: string;
  scope: string;
  fingerprint: string;
  approvedDigest: string;
  prior?: RemoteVersion;
  expectedBodyHash: string;
};
type Step = { intent: KnowledgeIntent; result?: RemoteVersion };

export function knowledgeStep(row: Record<string, unknown>): Step {
  const intent: KnowledgeIntent = JSON.parse(String(row.intent));
  if (
    intent.key !== row.operation || intent.serial !== row.serial ||
    intent.issue !== row.issue ||
    intent.featureHash !== row.feature || intent.knowledgeId !== row.note
  ) throw Error("Knowledge identity mismatch");
  return {
    intent,
    result: row.result === null ? undefined : JSON.parse(String(row.result)),
  };
}

// This ledger can share the queue file. Keep only identifiers, hashes and
// confirmed versions here. The queue owns the original note and its status.
export class KnowledgeLedger {
  private db: DatabaseSync;
  readonly creations: CreationHints;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_steps(
        operation TEXT PRIMARY KEY, serial INTEGER NOT NULL UNIQUE,
        note INTEGER NOT NULL UNIQUE, issue INTEGER NOT NULL,
        feature TEXT NOT NULL, intent TEXT NOT NULL, result TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS knowledge_pending
        ON knowledge_steps(feature) WHERE result IS NULL;
      CREATE INDEX IF NOT EXISTS knowledge_latest ON knowledge_steps(feature,serial);
      CREATE INDEX IF NOT EXISTS knowledge_remote
        ON knowledge_steps(json_extract(result,'$.id'),feature);
      CREATE INDEX IF NOT EXISTS knowledge_sources ON knowledge_steps(feature,issue);
    `);
    this.creations = new CreationHints(this.db, "knowledge_steps");
  }
  close() {
    this.db.close();
  }
  private step(row: Record<string, unknown> | undefined): Step | undefined {
    if (!row) return;
    const step = knowledgeStep(row);
    if (
      !this.creations.matches(
        step.intent,
        step.result?.id ?? step.intent.prior?.id,
      )
    ) throw Error("Knowledge creation identity mismatch");
    return step;
  }
  get(key: string) {
    return this.step(
      this.db.prepare(
        "SELECT * FROM knowledge_steps WHERE operation=?",
      ).get(key),
    );
  }
  head(featureHash: string) {
    return this.step(
      this.db.prepare(
        "SELECT * FROM knowledge_steps WHERE feature=? ORDER BY serial DESC LIMIT 1",
      ).get(featureHash),
    );
  }
  preceding(intent: KnowledgeIntent) {
    const prior = this.step(
      this.db.prepare(
        "SELECT * FROM knowledge_steps WHERE feature=? AND serial<? ORDER BY serial DESC LIMIT 1",
      ).get(intent.featureHash, intent.serial),
    );
    if (
      prior &&
      (!prior.result || prior.intent.scope !== intent.scope ||
        prior.intent.knowledgeId >= intent.knowledgeId)
    ) throw Error("Knowledge predecessor unavailable");
    return prior?.result;
  }
  *entries(featureHash: string) {
    this.head(featureHash);
    for (
      const row of this.db.prepare(
        "SELECT * FROM knowledge_steps WHERE feature=? ORDER BY serial",
      ).iterate(featureHash)
    ) {
      yield knowledgeStep(row);
    }
  }
  issues(featureHash: string) {
    return this.db.prepare(
      "SELECT DISTINCT issue FROM knowledge_steps WHERE feature=? AND result IS NOT NULL",
    ).all(featureHash).map((row) => Number(row.issue));
  }
  // One SQLite statement is the compare-and-swap on the feature head, even
  // across workers. A pending append or a changed prefix prevents a second PUT.
  begin(intent: KnowledgeIntent, authorize?: () => void) {
    return reserveDispatch(this.db, () => {
      this.head(intent.featureHash);
      authorize?.();
      return this.insert(intent);
    });
  }
  private insert(intent: KnowledgeIntent) {
    const { key, serial, issue, knowledgeId, featureHash, scope, prior } =
      intent;
    return !!this.db.prepare(`
      INSERT INTO knowledge_steps(operation,serial,note,issue,feature,intent)
        SELECT ?,?,?,?,?,? WHERE NOT EXISTS(
          SELECT 1 FROM knowledge_steps WHERE feature=?
          AND (serial>=? OR note>=? OR result IS NULL OR json_extract(intent,'$.scope') IS NOT ?)
        ) AND (SELECT result FROM knowledge_steps WHERE feature=? ORDER BY serial DESC LIMIT 1) IS ?
    `).run(
      key,
      serial,
      knowledgeId,
      issue,
      featureHash,
      JSON.stringify(intent),
      featureHash,
      serial,
      knowledgeId,
      scope,
      featureHash,
      prior ? JSON.stringify(prior) : null,
    ).changes;
  }
  confirm(intent: KnowledgeIntent, result: RemoteVersion) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const confirmed = this.creations.matches(intent, result.id) &&
        this.saveReceipt(intent, result);
      this.db.exec("COMMIT");
      return confirmed;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  private saveReceipt(intent: KnowledgeIntent, result: RemoteVersion) {
    if (
      (intent.prior && intent.prior.id !== result.id) ||
      result.version !== (intent.prior?.version ?? 0) + 1 ||
      result.bodyHash !== intent.expectedBodyHash ||
      result.receipt !== "confluence/" + result.id + "/" + result.version
    ) return false;
    const remote = JSON.stringify(result);
    return !!this.db.prepare(`
      UPDATE knowledge_steps SET result=?
        WHERE operation=? AND intent=? AND (result IS NULL OR result=?)
        AND NOT EXISTS(SELECT 1 FROM creation_hints WHERE ledger='knowledge_steps' AND operation=? AND remote<>?)
        AND NOT EXISTS(
          SELECT 1 FROM knowledge_steps WHERE json_extract(result,'$.id')=? AND feature<>?
        )
    `).run(
      remote,
      intent.key,
      JSON.stringify(intent),
      remote,
      intent.key,
      result.id,
      result.id,
      intent.featureHash,
    ).changes;
  }
}
