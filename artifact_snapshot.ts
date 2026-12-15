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

// The archive must be a static copy. Catch observable churn while reading
// other files without a second full pass over all ZIP bytes.
function stamp(path: string) {
  const f = Deno.lstatSync(path);
  if (!f.isFile) throw Error("Original unavailable");
  return JSON.stringify([f.dev, f.ino, f.size, f.mtime, f.ctime, f.birthtime]);
}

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
  if (!positive(issue) || !positive(event)) return null;
  return inspect(queue, directory, { issue, event });
}

export function auditArchivedArtifacts(queue: Copy, directory: string) {
  return inspect(queue, directory);
}

function inspect(
  queue: Copy,
  directory: string,
  target?: { issue: number; event: number },
) {
  try {
    if (
      !directory.trim() ||
      !/^sha256:[0-9a-f]{64}$/.test(queue.digest) ||
      snapshotDigest(queue.path) !== queue.digest
    ) return null;
    const db = new DatabaseSync(queue.path, { readOnly: true });
    try {
      if (!verified(db)) return null;
      const rows = db.prepare(
        `SELECT h.detail FROM history h JOIN jobs j ON j.issue=h.issue
        LEFT JOIN github_intake g ON g.issue=j.issue
        WHERE h.event='result' AND ${visible}
        ${target ? "AND h.issue=? AND h.id=?" : ""}`,
      ).iterate(...(target ? [target.issue, target.event] : []));
      const measured = new Map<
        number,
        {
          digest: string;
          run: string;
          sha: string;
          bound: boolean;
          stamp: string;
        }
      >();
      let measuredCases = 0,
        decisions = 0,
        originFiles = 0,
        withoutArtifacts = 0;
      const hasOrigins = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_artifact_origins'",
      ).get();
      for (const row of rows) {
        if (typeof row.detail !== "string") return null;
        const result = JSON.parse(row.detail);
        if (!target && (result.mode === "trial" || result.mode === "shadow")) {
          continue;
        }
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
          verifiedArtifacts(plan, { artifacts }).length !== artifacts.length
        ) return null;
        if (
          result.qa === "passed" && (
            artifacts.length !== plan.cases.length ||
            artifacts.some((a) => a.status !== "passed")
          )
        ) return null;
        if (
          result.qa === "failed" &&
          !artifacts.some((a) => a.status === "failed")
        ) return null;
        if (!artifacts.length) {
          if (
            result.originDigest !== undefined ||
            result.evidenceVerified !== false || result.qa !== "partial" ||
            !["qa", "queued"].includes(result.stage)
          ) return null;
          withoutArtifacts++;
          continue;
        }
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
        let origins = new Map<number, number>();
        if (hasOrigins) {
          const bound = artifactOrigins(db, files, plan);
          if (
            !bound ||
            (result.originDigest !== undefined &&
              result.originDigest !== bound.digest)
          ) return null;
          origins = bound.origins;
        } else if (result.originDigest !== undefined) return null;
        for (const [id, digest] of files) {
          const prior = measured.get(id);
          if (prior) {
            if (
              prior.digest !== digest || prior.run !== result.run ||
              prior.sha !== plan.sha || prior.bound !== origins.has(id)
            ) return null;
            continue;
          }
          const path = directory + "/" + id + ".zip";
          const before = stamp(path);
          if (
            origins.has(id) &&
            Deno.lstatSync(path).size !==
              origins.get(id)
          ) return null;
          if (regularFileDigest(path) !== digest) {
            return null;
          }
          measured.set(id, {
            digest,
            run: result.run,
            sha: plan.sha,
            bound: origins.has(id),
            stamp: before,
          });
          if (origins.has(id)) originFiles++;
        }
        measuredCases += artifacts.length;
        decisions++;
      }
      if (!decisions || snapshotDigest(queue.path) !== queue.digest) {
        return null;
      }
      for (const [id, file] of measured) {
        if (stamp(directory + "/" + id + ".zip") !== file.stamp) return null;
      }
      return {
        source: "local-history" as const,
        files: measured.size,
        originFiles,
        measuredCases,
        ...(!target ? { decisions, withoutArtifacts } : {}),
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
  const result = Deno.args.length === 4 && issue === "--all"
    ? auditArchivedArtifacts({ path, digest }, event)
    : Deno.args.length === 5 && /^[1-9]\d*$/.test(issue) &&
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
