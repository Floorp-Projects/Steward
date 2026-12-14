import { DatabaseSync } from "node:sqlite";
export type Target = "jira" | "confluence" | "discord" | "github";
export interface Operation {
  id: number;
  issue: number;
  target: Target;
  event: string;
  payload: string;
  tries: number;
}
export interface Adapter {
  // Resolve an existing receipt or atomically apply once under the same key.
  apply(key: string, op: Operation): string;
}
export class Outbox {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS operations(
 id INTEGER PRIMARY KEY AUTOINCREMENT,issue INTEGER,target TEXT,event TEXT,payload TEXT,
 tries INTEGER DEFAULT 0,receipt TEXT, error TEXT);
 CREATE INDEX IF NOT EXISTS pending ON operations(target,issue,id) WHERE receipt IS NULL;`);
  }
  reserve(issue: number, event: string, targets: Target[], payload: string) {
    for (const t of targets) {
      this.db.prepare(
        "INSERT INTO operations(issue,target,event,payload) VALUES(?,?,?,?)",
      ).run(issue, t, event, payload);
    }
  }
  pending() {
    return this.db.prepare(
      "SELECT * FROM operations WHERE receipt IS NULL ORDER BY id",
    ).all() as unknown as Operation[];
  }
  retry(id: number) {
    return this.db.prepare(
      "UPDATE operations SET tries=0,error=NULL WHERE id=? AND receipt IS NULL AND tries>=3",
    ).run(id).changes;
  }
  drain(adapter: Adapter) {
    const blocked = new Set<string>();
    for (const op of this.pending()) {
      const stream = op.target + "/" + op.issue;
      if (blocked.has(stream)) continue;
      if (
        !this.db.prepare(
          `UPDATE operations SET tries=tries+1 WHERE id=? AND receipt IS NULL AND tries<3
 AND (SELECT mode FROM settings)!='emergency'`,
        ).run(op.id).changes
      ) {
        blocked.add(stream);
        continue;
      }
      try {
        const receipt = adapter.apply("Floorp/" + stream + "/" + op.id, op);
        if (!receipt.trim()) throw Error();
        this.db.prepare("UPDATE operations SET receipt=?,error=NULL WHERE id=?")
          .run(receipt, op.id);
      } catch {
        blocked.add(stream);
        this.db.prepare(
          "UPDATE operations SET error='delivery uncertain' WHERE id=? AND receipt IS NULL",
        ).run(op.id);
      }
    }
  }
}

// Separate database models a remote service, including a lost response after commit.
export class MockServices implements Adapter {
  private db: DatabaseSync;
  loseReply?: Target;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS objects(ref TEXT PRIMARY KEY, snapshot TEXT);
 CREATE TABLE IF NOT EXISTS legacy(issue INTEGER PRIMARY KEY,thread TEXT UNIQUE,report TEXT,request TEXT,owner TEXT);
 CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY,ref TEXT,event TEXT,body TEXT);`,
    );
  }
  importThread(issue: number, thread: string, report: string, request: string) {
    if (
      !thread.trim() || !report.trim() || !request.trim() ||
      this.db.prepare("SELECT 1 FROM objects WHERE ref=?").get(
        "discord/" + issue,
      )
    ) return false;
    return !!this.db.prepare(
      "INSERT OR IGNORE INTO legacy VALUES(?,?,?,?,'legacy')",
    ).run(issue, thread, report, request).changes;
  }
  switchOwner(issue: number, from: "legacy" | "steward") {
    return !!this.db.prepare(
      "UPDATE legacy SET owner=? WHERE issue=? AND owner=?",
    ).run(from === "legacy" ? "steward" : "legacy", issue, from).changes;
  }
  objects() {
    return this.db.prepare("SELECT * FROM objects").all();
  }
  receipts() {
    return this.db.prepare("SELECT * FROM receipts").all();
  }
  close() {
    this.db.close();
  }
  apply(key: string, op: Operation) {
    const legacy = op.target === "discord"
      ? this.db.prepare("SELECT * FROM legacy WHERE issue=?").get(op.issue)
      : null;
    if (legacy && legacy.owner !== "steward") throw Error("Legacy owner");
    const ref = legacy
      ? "discord/thread/" + legacy.thread
      : op.target === "confluence" && op.event === "knowledge"
      ? "confluence/knowledge/" + op.issue + "/" + op.id
      : op.target + "/" + op.issue;
    if (
      op.target === "github" &&
      !["qa", "reporter", "closed", "reopened"].includes(op.event)
    ) throw Error("Unsupported operation");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const body = op.target === "github"
        ? JSON.stringify({
          bot: "Steward",
          action: ({
            qa: "upsert-pr",
            reporter: "question",
            closed: "close",
            reopened: "reopen",
          } as Record<string, string>)[op.event],
          links: ["jira/" + op.issue, "confluence/" + op.issue],
          event: op.event,
          issue: op.issue,
          branch: "steward/" + op.issue,
          sha: JSON.parse(op.payload).job.sha,
        })
        : op.payload;
      if (
        this.db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?,?,?)").run(
          key,
          ref,
          op.event,
          body,
        ).changes
      ) {
        this.db.prepare("INSERT OR REPLACE INTO objects VALUES(?,?)").run(
          ref,
          body,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (this.loseReply === op.target) {
      this.loseReply = undefined;
      throw Error("lost response");
    }
    return ref;
  }
}
