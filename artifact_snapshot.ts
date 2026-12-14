import { artifactOrigins } from "./artifact_origins.ts";
import { DatabaseSync } from "node:sqlite";
import { type Plan, type Report, verifiedArtifacts } from "./actions.ts";
import { visible } from "./outcome_evidence.ts";
import {
  type Copy,
  regularFileDigest,
  snapshotDigest,
  verified,
} from "./snapshot.ts";

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

// Re-measure only the originals cited in a specific historical decision.
// Later CI reruns may have updated the live plan, so use the plan captured
// in that decision. This cannot establish completeness or approve a release.
export function inspectArchivedArtifacts(
  queue: Copy,
  issue: number,
  event: number,
  directory: string,
) {
  try {
    if (
      !positive(issue) || !positive(event) || !directory.trim() ||
      !/^sha256:[0-9a-f]{64}$/.test(queue.digest) ||
      snapshotDigest(queue.path) !== queue.digest
    ) return null;
    const db = new DatabaseSync(queue.path, { readOnly: true });
    try {
      if (!verified(db)) return null;
      const row = db.prepare(
        `SELECT h.detail FROM history h JOIN jobs j ON j.issue=h.issue
        LEFT JOIN github_intake g ON g.issue=j.issue
        WHERE h.issue=? AND h.id=? AND h.event='result' AND ${visible}`,
      ).get(issue, event);
      if (!row || typeof row.detail !== "string") return null;
      const result = JSON.parse(row.detail);
      const { plan, artifacts } = result.evidence as {
        plan: Plan;
        artifacts: Report["artifacts"];
      };
      if (
        result.mode !== "enforce" || !positive(plan.runId) ||
        !positive(plan.attempt) ||
        result.run !== plan.runId + "/" + plan.attempt ||
        plan.sha !== result.sha ||
        typeof plan.sha !== "string" || !/^[a-f0-9]{40}$/.test(plan.sha) ||
        typeof plan.version !== "string" || !plan.version.trim() ||
        typeof plan.build !== "string" || !plan.build.trim() ||
        !Array.isArray(plan.cases) || !Array.isArray(artifacts) ||
        !artifacts.length ||
        verifiedArtifacts(plan, { artifacts }).length !== artifacts.length
      ) return null;
      const files = new Map<number, string>();
      for (const a of artifacts) {
        if (
          typeof a.digest !== "string" ||
          !["windows", "macos", "linux"].includes(a.os) ||
          typeof a.name !== "string" || !a.name.trim() ||
          !["passed", "failed", "partial"].includes(a.status)
        ) return null;
        files.set(a.id, a.digest);
      }
      // Older queues retain measurements but may predate origin binding.
      // Never label such measurements as corroborated by the origin ledger.
      const origins = new Map<number, number>();
      if (
        db.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_artifact_origins'",
        ).get()
      ) {
        const { rows, digest } = artifactOrigins(db, files.keys());
        if (
          result.originDigest !== undefined && result.originDigest !== digest
        ) return null;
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
      } else if (result.originDigest !== undefined) return null;
      for (const [id, digest] of files) {
        if (
          origins.has(id) &&
          Deno.lstatSync(directory + "/" + id + ".zip").size !== origins.get(id)
        ) return null;
        if (regularFileDigest(directory + "/" + id + ".zip") !== digest) {
          return null;
        }
      }
      if (snapshotDigest(queue.path) !== queue.digest) return null;
      return {
        source: "local-history" as const,
        files: files.size,
        originFiles: origins.size,
        measuredCases: artifacts.length,
        releaseAllowed: false as const,
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [path, digest, issue, event, dir] = Deno.args;
  const result = Deno.args.length === 5 && /^[1-9]\d*$/.test(issue) &&
      /^[1-9]\d*$/.test(event)
    ? inspectArchivedArtifacts(
      { path, digest },
      Number(issue),
      Number(event),
      dir,
    )
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Historical artifacts unverified.");
    Deno.exitCode = 1;
  }
}
