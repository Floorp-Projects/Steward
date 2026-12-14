import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

// For a detached single-file SQLite copy in an isolated, static directory.
// The expected hash must come from the independent backup inventory.
export function snapshotDigest(path: string) {
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    try {
      Deno.lstatSync(path + suffix);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e;
    }
    throw Error("Not a standalone snapshot");
  }
  if (!Deno.lstatSync(path).isFile) throw Error("Expected a regular file");
  using f = Deno.openSync(path, { read: true });
  const hash = createHash("sha256"), buffer = new Uint8Array(65536);
  for (let n = f.readSync(buffer); n !== null; n = f.readSync(buffer)) {
    hash.update(buffer.subarray(0, n));
  }
  return "sha256:" + hash.digest("hex");
}

// Never start Queue, run schema migrations, consume a command, expose case
// contents or infer non-delivery from a point-in-time backup.
export function inspectSnapshot(path: string, expected: string) {
  try {
    if (
      !/^sha256:[a-f0-9]{64}$/.test(expected) ||
      snapshotDigest(path) !== expected
    ) return null;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      if (
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !==
          "ok" ||
        db.prepare("PRAGMA foreign_key_check").get()
      ) return null;
      const row = db.prepare(`SELECT
        (SELECT COUNT(*) FROM jobs WHERE stage='working') AS working,
        (SELECT COUNT(*) FROM github_branch_writes WHERE confirmed=0) AS branches,
        (SELECT COUNT(*) FROM jira_workflow_writes WHERE receipt IS NULL) AS transitions,
        COUNT(*) AS outstanding,
        COUNT(CASE WHEN tries>0 AND error IS NOT 'not sent' THEN 1 END) AS uncertain
        FROM operations WHERE receipt IS NULL AND
        (withdrawn=0 OR (tries>0 AND error IS NOT 'not sent'))`).get()!;
      if (snapshotDigest(path) !== expected) return null;
      return {
        releaseAllowed: false as const,
        working: Number(row.working),
        branchChecks: Number(row.branches),
        jiraTransitions: Number(row.transitions),
        outstanding: Number(row.outstanding),
        uncertain: Number(row.uncertain),
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [path, digest] = Deno.args;
  const result = Deno.args.length === 2 ? inspectSnapshot(path, digest) : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Snapshot unverified. Keep delivery and workers stopped.");
    Deno.exitCode = 1;
  }
}
