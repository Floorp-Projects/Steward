import type { FormalInputs, Selector } from "./formal_sources.ts";
import { githubArtifacts } from "./github_artifacts.ts";
import { githubCaseFiles } from "./github_case_file.ts";
import {
  githubWorkflowRuns,
  type WorkflowBinding,
} from "./github_workflow_runs.ts";
import type { GitHubTransport } from "./github_http.ts";
import type { Queue } from "./queue.ts";

type Authority =
  & Omit<
    FormalInputs,
    "caseFile" | "original" | "pullState" | "workflowIdentity"
  >
  & Required<Pick<FormalInputs, "pullState">>;

// Bind all three readers to the same approved policy snapshot and queue.
// The transport never supplies approvals, enforce mode or case semantics.
export function githubFormalInputs(options: {
  queue: Queue;
  request: GitHubTransport;
  bindings: readonly WorkflowBinding[];
  authority: Authority;
  directory: string;
  maxBytes: number;
  maxPages?: number;
}): FormalInputs {
  const { queue, request, authority, maxPages, directory, maxBytes } = options;
  const bindings = structuredClone(options.bindings);
  const subjectKey = (b: Selector) =>
    JSON.stringify([b.repo, b.issue, b.pr, b.sha, b.revision]);
  const selectorKey = (b: Selector) =>
    JSON.stringify([subjectKey(b), b.authority, b.workflow, b.check]);
  const selectors = new Map<string, Readonly<WorkflowBinding>>();
  const subjects = new Map<
    string,
    { repository: number; head: number; workflows: Set<number> }
  >();
  for (const b of bindings) {
    const key = subjectKey(b);
    const selector = selectorKey(b);
    const subject = subjects.get(key) ??
      {
        repository: b.repositoryId,
        head: b.headRepositoryId,
        workflows: new Set<number>(),
      };
    if (
      selectors.has(selector) || subject.repository !== b.repositoryId ||
      subject.head !== b.headRepositoryId || subject.workflows.has(b.workflowId)
    ) {
      throw Error("Ambiguous QA workflow bindings");
    }
    subject.workflows.add(b.workflowId);
    selectors.set(selector, Object.freeze(b));
    subjects.set(key, subject);
  }
  return {
    workflowIdentity: (selector) => selectors.get(selectorKey(selector)),
    timeoutMs: authority.timeoutMs,
    collectorDigest: authority.collectorDigest,
    actors: authority.actors?.bind(authority),
    change: authority.change.bind(authority),
    definition: authority.definition.bind(authority),
    pullState: authority.pullState.bind(authority),
    verification: authority.verification.bind(authority),
    review: authority.review.bind(authority),
    results: authority.results.bind(authority),
    caseFile: githubCaseFiles(request),
    runs: githubWorkflowRuns(
      queue,
      request,
      bindings,
      authority.runs.bind(authority),
      { maxPages },
    ),
    ...githubArtifacts({
      queue,
      request,
      bindings,
      approved: authority.index.bind(authority),
      directory,
      maxBytes,
      maxPages,
    }),
  };
}
