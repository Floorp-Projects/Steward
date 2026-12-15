import {
  formalAuthority,
  formalDecisions,
  mergeAuthority,
} from "./formal_authority.ts";
import type { AuthorityRequest } from "./authority_json.ts";
import { formalRegistry } from "./formal_registry.ts";
import { githubFormalInputs } from "./github_formal_inputs.ts";
import type { WorkflowBinding } from "./github_workflow_runs.ts";
import type { reviewFormalPage } from "./formal_monitor.ts";
import { exactFields, parseUniqueJson } from "./unique_json.ts";
import { type Queue, REPO } from "./queue.ts";
import type { Locale } from "./public_reply.ts";

function requireSetting(v: unknown): asserts v {
  if (!v) throw Error("Invalid formal monitor configuration");
}
function integer(n: unknown, max = 2147483647): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= max;
}
function label(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}
function binding(row: unknown): row is WorkflowBinding {
  return exactFields(row, [
    "repo",
    "issue",
    "pr",
    "sha",
    "revision",
    "authority",
    "workflow",
    "check",
    "repositoryId",
    "headRepositoryId",
    "workflowId",
  ]) && row.repo === REPO &&
    [row.issue, row.pr, row.repositoryId, row.headRepositoryId, row.workflowId]
      .every((n) => integer(n, Number.MAX_SAFE_INTEGER)) &&
    label(row.sha) && /^[0-9a-f]{40}$/.test(row.sha) && label(row.revision) &&
    label(row.authority) && label(row.workflow) &&
    (row.check === null || label(row.check));
}
type Schedule = Omit<Parameters<typeof reviewFormalPage>[1], "after">;

// Parse the complete, operator-provided configuration before opening a queue.
// The only GitHub operations in this schedule are reads.
export function formalConfiguration(
  path: string,
  github: typeof fetch,
  request: AuthorityRequest,
) {
  const info = Deno.lstatSync(path);
  requireSetting(info.isFile && info.size > 0 && info.size <= 1048576);
  const bytes = Deno.readFileSync(path);
  requireSetting(bytes.length === info.size);
  const value: unknown = parseUniqueJson(bytes);
  const fields = [
    "limit",
    "timeoutMs",
    "readMs",
    "maxAgeMs",
    "maxBytes",
    "maxPages",
    "directory",
    "bindings",
    "sources",
  ];
  requireSetting(
    exactFields(value, fields) || exactFields(value, [...fields, "merge"]),
  );
  const {
    limit,
    timeoutMs,
    readMs,
    maxAgeMs,
    maxBytes,
    maxPages,
    directory,
    bindings,
    sources,
    merge,
  } = value;
  requireSetting(
    integer(limit, 100) && integer(timeoutMs) && integer(readMs) &&
      integer(maxAgeMs) && integer(maxBytes, Number.MAX_SAFE_INTEGER) &&
      integer(maxPages, 10) && label(directory) &&
      Deno.lstatSync(directory).isDirectory &&
      Array.isArray(bindings) && bindings.length && bindings.every(binding) &&
      exactFields(sources, [
        "plan",
        "results",
        "index",
        "actors",
        "verification",
        "review",
      ]),
  );
  function provider(source: unknown) {
    requireSetting(
      exactFields(source, ["authority", "origin"]) && label(source.origin) &&
        label(source.authority),
    );
    return {
      origin: source.origin,
      authority: source.authority,
      timeoutMs: Number(readMs),
      maxAgeMs: Number(maxAgeMs),
      request,
    };
  }
  const config = {
    plan: provider(sources.plan),
    results: provider(sources.results),
    index: provider(sources.index),
  };
  const authority = {
    ...formalRegistry(config, bindings),
    timeoutMs: readMs,
    actors: formalAuthority(provider(sources.actors)).actors,
    pullState: formalAuthority(config.plan).pullState,
    verification: formalDecisions(provider(sources.verification)).verification,
    review: formalDecisions(provider(sources.review)).review,
  };
  let mergePolicy: Schedule["merge"];
  if (merge !== undefined) {
    requireSetting(
      exactFields(merge, ["provider", "targetBranch", "locales"]) &&
        label(merge.targetBranch) && merge.locales &&
        typeof merge.locales === "object" && !Array.isArray(merge.locales),
    );
    const locales = new Map<number, Locale>();
    for (const [id, locale] of Object.entries(merge.locales)) {
      requireSetting(
        String(Number(id)) === id &&
          integer(Number(id), Number.MAX_SAFE_INTEGER) &&
          (locale === "ja" || locale === "en"),
      );
      locales.set(Number(id), locale);
    }
    mergePolicy = {
      request: github,
      policy: {
        targetBranch: merge.targetBranch,
        authority: mergeAuthority(provider(merge.provider)),
      },
      locale: (issue) => locales.get(issue) ?? null,
    };
  }
  return (queue: Queue): Schedule => ({
    limit,
    timeoutMs,
    merge: mergePolicy,
    inputs: githubFormalInputs({
      queue,
      request: (req) => github(req),
      bindings,
      authority,
      directory,
      maxBytes,
      maxPages,
    }),
  });
}
