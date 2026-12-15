import { formalExpired, type FormalWindow } from "./formal_window.ts";
import {
  type ExecutionRef,
  type FormalInputs,
  type Metadata,
  sameSelector,
} from "./formal_sources.ts";
import { actionPages, pageLimit } from "./github_action_pages.ts";
import type { GitHubTransport } from "./github_http.ts";
import type { WorkflowBinding } from "./github_workflow_runs.ts";
import { type Queue, REPO } from "./queue.ts";

type File = Metadata & { size: number };
type Catalog = {
  window: FormalWindow;
  ref: ExecutionRef;
  files: Map<number, File>;
};

function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function matches(ref: ExecutionRef, run: ExecutionRef) {
  return sameSelector(ref, run) && ref.runId === run.runId &&
    ref.attempt === run.attempt;
}

// A read-only staging directory owned by the independent archive collector.
// Never use remote filenames, download URLs or paths from the case report.
async function readOriginal(path: string, size: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const info = await Deno.lstat(path);
  if (!info.isFile || info.size !== size) return null;
  signal.throwIfAborted();
  using file = await Deno.open(path, { read: true });
  const opened = await file.stat();
  if (!opened.isFile || opened.size !== size) return null;
  signal.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const count = await file.read(bytes.subarray(offset, offset + 65536));
    if (!count) return null;
    offset += count;
  }
  if (await file.read(new Uint8Array(1)) !== null || signal.aborted) {
    return null;
  }
  return bytes;
}

export function githubArtifacts(options: {
  queue: Queue;
  request: GitHubTransport;
  bindings: readonly WorkflowBinding[];
  approved: FormalInputs["index"];
  directory: string;
  maxBytes: number;
  maxPages?: number;
}): Pick<FormalInputs, "index" | "original"> {
  const { queue, request, approved, directory, maxBytes } = options;
  if (!directory.trim() || !positive(maxBytes)) {
    throw Error("Invalid archive source");
  }
  const limit = pageLimit(options.maxPages);
  const policies = structuredClone(options.bindings);
  // formalSources creates a fresh frozen run per collection. Never reuse an
  // earlier index for a retry, another issue, or the final confirmation.
  const catalogs = new WeakMap<ExecutionRef, Catalog>();
  return {
    async index(run, signal) {
      const ref = Object.freeze({ ...run });
      // Invalidate immediately, including a pending earlier read. Publish
      // entries only if this is still the most recent request for this run.
      const catalog: Catalog = { window: {}, ref, files: new Map() };
      catalogs.set(run, catalog);
      const candidates = policies.filter((p) => sameSelector(p, ref));
      const binding = candidates[0];
      if (
        signal.aborted || ref.repo !== REPO || ref.check !== null ||
        !positive(ref.runId) || !positive(ref.attempt) ||
        !positive(ref.issue) || !positive(ref.pr) ||
        typeof ref.sha !== "string" || !/^[a-f0-9]{40}$/.test(ref.sha) ||
        candidates.length !== 1 || !positive(binding.repositoryId) ||
        !positive(binding.headRepositoryId) || !positive(binding.workflowId)
      ) return null;
      try {
        const index = structuredClone(await approved(ref, signal));
        if (
          signal.aborted || catalogs.get(run) !== catalog || !index ||
          !matches(index, ref) ||
          !Array.isArray(index.entries) || !index.entries.length ||
          index.entries.length > 100
        ) return null;
        if (index.validUntil !== undefined) {
          if (!positive(index.validUntil)) return null;
          catalog.window = {
            validUntil: index.validUntil,
            expiresAt: performance.now() + (index.validUntil - Date.now()),
          };
          if (formalExpired(catalog.window)) return null;
        }
        const rows = await actionPages(
          request,
          "/actions/runs/" + ref.runId + "/artifacts?per_page=100",
          binding.repositoryId,
          "artifacts",
          limit,
          signal,
        );
        if (signal.aborted || catalogs.get(run) !== catalog) return null;
        const listed = new Map(rows.map((row) => [Number(row.id), row]));
        const files = new Map<number, File>();
        let remaining = maxBytes;
        for (const entry of index.entries) {
          const { id, digest, version, build } = entry;
          const item = listed.get(id), origin = item?.workflow_run;
          // An Actions run ID can span retries. Only the independent index
          // establishes membership of an ID in this exact attempt and case.
          if (
            !item || files.has(id) || item.expired !== false ||
            !positive(item.size_in_bytes) || item.size_in_bytes > remaining ||
            typeof digest !== "string" ||
            !/^sha256:[a-f0-9]{64}$/.test(digest) || item.digest !== digest ||
            !record(origin) || origin.id !== ref.runId ||
            origin.head_sha !== ref.sha ||
            origin.repository_id !== binding.repositoryId ||
            origin.head_repository_id !== binding.headRepositoryId ||
            ("run_attempt" in origin && origin.run_attempt !== ref.attempt) ||
            ("workflow_id" in origin &&
              origin.workflow_id !== binding.workflowId)
          ) return null;
          files.set(id, {
            id,
            digest,
            version,
            build,
            size: item.size_in_bytes,
          });
          remaining -= item.size_in_bytes;
        }
        if (catalogs.get(run) !== catalog || !matches(ref, run)) return null;
        if (
          !queue.bindArtifactOrigins(binding, ref, files, {
            ...catalog.window,
            signal,
          }) || signal.aborted || formalExpired(catalog.window)
        ) {
          return null;
        }
        catalog.files = files;
        return index;
      } catch {
        return null;
      }
    },
    async original(run, id, signal) {
      const catalog = catalogs.get(run), file = catalog?.files.get(id);
      if (
        !catalog || !file || signal.aborted || formalExpired(catalog.window) ||
        !matches(catalog.ref, run)
      ) {
        return null;
      }
      try {
        const { size, ...metadata } = file;
        const bytes = await readOriginal(
          directory + "/" + id + ".zip",
          size,
          signal,
        );
        if (
          !bytes || signal.aborted || formalExpired(catalog.window) ||
          catalogs.get(run) !== catalog ||
          !matches(catalog.ref, run)
        ) return null;
        // assessArchives computes the SHA-256 of the private byte snapshot.
        return { ...catalog.ref, ...metadata, bytes };
      } catch {
        return null;
      }
    },
  };
}
