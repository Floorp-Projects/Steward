import { createHash } from "node:crypto";
import { type FormalAuthorityConfig, qaReader } from "./formal_authority.ts";
import {
  type Definition,
  type Execution,
  type ExecutionRef,
  type FormalInputs,
  sameSelector,
  type Selector,
} from "./formal_sources.ts";
import type { WorkflowBinding } from "./github_workflow_runs.ts";
import { REPO } from "./queue.ts";
import { exactFields as shape } from "./unique_json.ts";

function requireObservation(value: unknown): asserts value {
  if (!value) throw Error("Incomplete QA observation");
}
function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
const text = (s: unknown): s is string => typeof s === "string" && !!s.trim();
const sha = (s: unknown): s is string => text(s) && /^[a-f0-9]{40}$/.test(s);
const digest = (s: unknown): s is string =>
  text(s) && /^sha256:[a-f0-9]{64}$/.test(s);
const subject = ["pr", "sha", "base", "diffDigest"];
const systems = ["windows", "macos", "linux"];
const caseIndex = (n: unknown) => n === 0 || positive(n);
function definition(value: unknown, issue: number): Definition {
  requireObservation(
    shape(value, [
      ...subject,
      "enabled",
      "revision",
      "version",
      "build",
      "qa",
      "checks",
      "cases",
      "excluded",
      "criteria",
      "regression",
    ]),
  );
  const {
    pr,
    sha: head,
    base,
    diffDigest,
    enabled,
    revision,
    version,
    build,
    qa,
    checks,
    cases,
    excluded,
    criteria,
    regression,
  } = value;
  requireObservation(
    positive(pr) && sha(head) && sha(base) && digest(diffDigest) &&
      enabled === true && text(revision) && text(version) && text(build) &&
      shape(qa, ["authority", "workflow"]) && text(qa.authority) &&
      text(qa.workflow) &&
      Array.isArray(checks) && checks.length &&
      checks.every((c) =>
        shape(c, ["name", "authority", "workflow"]) && text(c.name) &&
        text(c.authority) && text(c.workflow)
      ) &&
      Array.isArray(cases) && cases.length &&
      cases.every((c) =>
        shape(c, ["os", "name", "source", "sourceDigest"]) && text(c.os) &&
        systems.includes(c.os) && text(c.name) && text(c.source) &&
        digest(c.sourceDigest)
      ) &&
      excluded && typeof excluded === "object" && !Array.isArray(excluded) &&
      Object.entries(excluded).every(([os, reason]) =>
        systems.includes(os) && text(reason)
      ) &&
      Array.isArray(criteria) && criteria.length &&
      criteria.every((c) =>
        shape(c, ["criterion", "caseIndex"]) && text(c.criterion) &&
        caseIndex(c.caseIndex)
      ) &&
      shape(regression, ["reference", "caseIndex"]) &&
      text(regression.reference) && caseIndex(regression.caseIndex),
  );
  // The scheduling layer also checks case membership and baseline equality.
  return { ...value, repo: REPO, issue } as Definition;
}
const identifiers = [
  "pr",
  "sha",
  "revision",
  "authority",
  "workflow",
  "check",
  "repositoryId",
  "headRepositoryId",
  "workflowId",
];
function matches(row: Record<string, unknown>, binding: WorkflowBinding) {
  return identifiers.every((key) =>
    row[key] === binding[key as keyof WorkflowBinding]
  );
}
type Config = {
  plan: FormalAuthorityConfig;
  results: FormalAuthorityConfig;
  index: FormalAuthorityConfig;
};
type Registry = Pick<
  FormalInputs,
  "collectorDigest" | "change" | "definition" | "runs" | "results" | "index"
>;
export function formalRegistry(
  config: Config,
  bindings: readonly WorkflowBinding[],
): Registry {
  requireObservation(
    config.results.origin !== config.index.origin ||
      config.results.authority !== config.index.authority,
  );
  const plan = qaReader(config.plan),
    results = qaReader(config.results),
    index = qaReader(config.index);
  const origins = [config.plan, config.results, config.index].map(
    (c) => [c.origin, c.authority],
  );
  const collectorDigest = "sha256:" +
    createHash("sha256").update(JSON.stringify(["qa-registry-v1", ...origins]))
      .digest("hex");
  const policies = structuredClone(bindings);
  function find(selector: Selector) {
    const found = policies.filter((p) => sameSelector(p, selector));
    requireObservation(
      found.length === 1 && selector.repo === REPO &&
        positive(found[0].workflowId) && positive(found[0].repositoryId) &&
        positive(found[0].headRepositoryId),
    );
    return found[0];
  }
  async function catalog(
    run: ExecutionRef,
    kind: "index" | "results",
    signal: AbortSignal,
  ) {
    const binding = find(run);
    requireObservation(
      run.check === null && positive(run.runId) && positive(run.attempt),
    );
    const obs = await (kind === "index" ? index : results)(
      run.issue,
      `${kind}/${run.runId}/${run.attempt}`,
      signal,
    );
    const key = kind === "index" ? "entries" : "artifacts";
    requireObservation(
      obs && shape(obs.value, [...identifiers, "runId", "attempt", key]) &&
        matches(obs.value, binding) && obs.value.runId === run.runId &&
        obs.value.attempt === run.attempt,
    );
    const items = obs.value[key];
    requireObservation(Array.isArray(items) && items.length > 0);
    const fields = ["id", "digest", "version", "build"];
    for (const item of items) {
      requireObservation(
        shape(item, [
          ...fields,
          ...(kind === "index"
            ? ["cases"]
            : ["sha", "runId", "attempt", "os", "name", "status"]),
        ]) && positive(item.id) && digest(item.digest) && text(item.version) &&
          text(item.build),
      );
      if (kind === "index") {
        requireObservation(
          Array.isArray(item.cases) && item.cases.length &&
            item.cases.every((c) =>
              shape(c, ["os", "name"]) && text(c.os) &&
              systems.includes(c.os) && text(c.name)
            ),
        );
      } else {
        requireObservation(
          item.sha === run.sha && item.runId === run.runId &&
            item.attempt === run.attempt && text(item.os) &&
            systems.includes(item.os) && text(item.name) && text(item.status) &&
            ["passed", "partial", "failed"].includes(item.status),
        );
      }
    }
    return { items, validUntil: obs.validUntil };
  }
  return {
    collectorDigest,
    async change(issue, signal) {
      const obs = await plan(issue, "change", signal);
      requireObservation(obs && shape(obs.value, [...subject, "implementers"]));
      const { pr, sha: head, base, diffDigest, implementers } = obs.value;
      requireObservation(
        positive(pr) && sha(head) && sha(base) && digest(diffDigest) &&
          Array.isArray(implementers) && implementers.length &&
          implementers.every(text),
      );
      return {
        repo: REPO,
        issue,
        pr,
        sha: head,
        base,
        diffDigest,
        implementers,
        validUntil: obs.validUntil,
      };
    },
    async definition(issue, signal) {
      const obs = await plan(issue, "definition", signal);
      return obs
        ? { ...definition(obs.value, issue), validUntil: obs.validUntil }
        : null;
    },
    async runs(selector, signal, observePage) {
      const binding = find(selector);
      const executions: Execution[] = [];
      let pages = 1, batch: unknown, validUntil = Infinity;
      try {
        for (let page = 1; page <= pages; page++) {
          const obs = await plan(
            selector.issue,
            `runs/${binding.workflowId}/${page}`,
            signal,
          );
          requireObservation(
            obs &&
              shape(obs.value, [
                ...identifiers,
                "batch",
                "page",
                "pages",
                "complete",
                "executions",
              ]) && matches(obs.value, binding),
          );
          const value = obs.value;
          requireObservation(
            value.page === page && positive(value.pages) &&
              value.pages <= 100 && text(value.batch) &&
              typeof value.complete === "boolean" &&
              Array.isArray(value.executions) &&
              value.executions.length,
          );
          if (page === 1) {
            pages = value.pages;
            batch = value.batch;
          }
          let consistent = pages === value.pages && batch === value.batch &&
            value.complete;
          validUntil = Math.min(validUntil, obs.validUntil);
          const offset = executions.length;
          for (const item of value.executions) {
            if (
              !shape(item, ["runId", "attempt", "mode", "status"]) ||
              !positive(item.runId) || !positive(item.attempt) ||
              (item.mode !== "enforce" && item.mode !== "trial" &&
                item.mode !== "shadow") ||
              (item.status !== "passed" && item.status !== "pending" &&
                item.status !== "failed")
            ) {
              consistent = false;
              continue;
            }
            if (item.mode !== "enforce") consistent = false;
            executions.push({
              ...selector,
              runId: item.runId,
              attempt: item.attempt,
              mode: item.mode,
              status: item.status,
            });
          }
          if (consistent && page < pages && observePage) {
            signal.throwIfAborted();
            observePage(executions.slice(offset));
          }
          if (!consistent) return { complete: false, executions };
        }
        return { complete: true, executions, validUntil };
      } catch {
        // A verified prefix can retire old attempts but cannot prove the latest run.
        return { complete: false, executions };
      }
    },
    async results(run, signal) {
      const { items, validUntil } = await catalog(run, "results", signal);
      return { ...run, artifacts: items, validUntil };
    },
    async index(run, signal) {
      const { items, validUntil } = await catalog(run, "index", signal);
      return { ...run, entries: items, validUntil };
    },
  };
}
