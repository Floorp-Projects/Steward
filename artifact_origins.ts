import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Stable across schema additions and insertion order. A historical result
// with no bound origin retains the legacy measurement-only interpretation.
export function artifactOrigins(
  db: DatabaseSync,
  files: ReadonlyMap<number, string>,
  plan: Pick<import("./actions.ts").Plan, "runId" | "attempt" | "sha">,
) {
  const rows = db.prepare(`SELECT repository,artifact,workflow,head_repository,
   sha,run,attempt,digest,bytes FROM github_artifact_origins
   WHERE artifact IN (SELECT value FROM json_each(?))
   ORDER BY repository,artifact`).all(JSON.stringify([...files.keys()]));
  const digest = rows.length
    ? "sha256:" +
      createHash("sha256").update(JSON.stringify(rows)).digest("hex")
    : undefined;
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  const origins = new Map<number, number>();
  let scope: string | undefined;
  for (const row of rows) {
    const id = Number(row.artifact);
    const key = JSON.stringify([
      row.repository,
      row.workflow,
      row.head_repository,
    ]);
    if (
      ![row.repository, row.workflow, row.head_repository, row.bytes]
        .every((n) => typeof n === "number" && positive(n)) ||
      origins.has(id) || (scope !== undefined && scope !== key) ||
      row.sha !== plan.sha ||
      row.run !== plan.runId || row.attempt !== plan.attempt ||
      row.digest !== files.get(id)
    ) return null;
    scope = key;
    origins.set(id, Number(row.bytes));
  }
  if (origins.size && origins.size !== files.size) return null;

  return { origins, digest };
}

export function resultOriginDigest(db: DatabaseSync, evidence: unknown) {
  const { plan, artifacts } = (evidence ?? {}) as {
    plan?: import("./actions.ts").Plan;
    artifacts?: unknown;
  };
  if (!plan || !Array.isArray(artifacts) || !artifacts.length) return;
  const files = new Map<number, string>();
  for (const a of artifacts) {
    if (
      !Number.isSafeInteger(a?.id) || a.id < 1 || typeof a.digest !== "string"
    ) return null;
    if (files.has(a.id) && files.get(a.id) !== a.digest) return null;
    files.set(a.id, a.digest);
  }
  const result = artifactOrigins(db, files, plan);
  return result === null ? null : result.digest;
}
