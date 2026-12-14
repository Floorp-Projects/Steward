import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Stable across schema additions and insertion order. A historical result
// with no bound origin retains the legacy measurement-only interpretation.
export function artifactOrigins(db: DatabaseSync, ids: Iterable<number>) {
  const rows = db.prepare(`SELECT repository,artifact,workflow,head_repository,
   sha,run,attempt,digest,bytes FROM github_artifact_origins
   WHERE artifact IN (SELECT value FROM json_each(?))
   ORDER BY repository,artifact`).all(JSON.stringify([...ids]));
  const digest = rows.length
    ? "sha256:" +
      createHash("sha256").update(JSON.stringify(rows)).digest("hex")
    : undefined;
  return { rows, digest };
}

export function resultOriginDigest(db: DatabaseSync, evidence: unknown) {
  const artifacts = (evidence as { artifacts?: unknown } | null)?.artifacts;
  if (!Array.isArray(artifacts) || !artifacts.length) return;
  const ids = new Set<number>();
  for (const a of artifacts) {
    if (!Number.isSafeInteger(a?.id) || a.id < 1) return;
    ids.add(a.id);
  }
  return artifactOrigins(db, ids).digest;
}
