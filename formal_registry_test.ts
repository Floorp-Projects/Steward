import { formalRegistry } from "./formal_registry.ts";
import { REPO } from "./queue.ts";

const binding = {
  repo: REPO,
  issue: 42,
  pr: 51,
  sha: "b".repeat(40),
  check: "build",
  authority: "builder",
  workflow: "build",
  revision: "v1",
  repositoryId: 7,
  headRepositoryId: 9,
  workflowId: 10,
};
const { repo, issue, ...identity } = binding;
function check(v: unknown): asserts v {
  if (!v) throw Error("Unexpected QA registry evidence");
}
const signal = new AbortController().signal;
function fixture(value: (page: number) => object) {
  const plan = {
    authority: "qa",
    origin: "https://qa.invalid",
    timeoutMs: 1000,
    maxAgeMs: 3000,
    request: (req: Request) => {
      const page = Number(req.url.split("/").at(-1));
      const observed = Date.now();
      return Promise.resolve(
        Response.json({
          repo,
          issue,
          authority: "qa",
          nonce: req.headers.get("X-Steward-Nonce"),
          observed,
          expires: observed + 2000,
          value: value(page),
        }),
      );
    },
  };
  return formalRegistry({
    plan,
    results: { ...plan, authority: "outcomes" },
    index: { ...plan, authority: "catalog" },
  }, [binding]);
}
Deno.test("承認台帳の分割中に新試行が見えてもページの版違い・未完了・試行運転では合格にしない", async () => {
  for (const fault of ["batch", "incomplete", "trial", "other", "malformed"]) {
    const registry = fixture((page) => {
      const entry = {
        runId: 78,
        attempt: page === 1 ? 2 : 3,
        mode: page === 2 && fault === "trial" ? "trial" : "enforce",
        status: "passed",
      };
      return {
        ...identity,
        workflowId: page === 2 && fault === "other" ? 11 : 10,
        batch: page === 2 && fault === "batch" ? "b" : "a",
        page,
        pages: 2,
        complete: !(page === 2 && fault === "incomplete"),
        executions: page === 2 && fault === "malformed"
          ? [null, entry]
          : [entry],
      };
    });
    const history = await registry.runs(binding, signal);
    check(!history.complete);
    check(history.executions[0]?.attempt === 2);
    if (
      history.executions.some((r) => r.attempt === 3) !== (fault !== "other")
    ) throw Error("Lost or misattributed rerun: " + fault);
  }
});
