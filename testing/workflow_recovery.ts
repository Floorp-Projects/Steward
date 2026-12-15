import { Queue } from "../queue.ts";
import { githubWorkflowRuns } from "../github_workflow_runs.ts";
import {
  binding,
  current,
  interruptedRegistry,
  row,
} from "./workflow_fixture.ts";
import { eq } from "./signed_case.ts";
export const interruptedWorkflow = 95;
export async function workflowRecovery(
  path: string,
  child: boolean,
  registry = false,
) {
  const q = new Queue(path);
  try {
    const read = (attempt: number, partial = false) =>
      githubWorkflowRuns(
        q,
        () =>
          Promise.resolve(Response.json({
            total_count: partial ? 2 : 1,
            workflow_runs: [{
              ...row,
              run_attempt: attempt,
              conclusion: partial ? "failure" : "success",
            }],
          })),
        [binding],
        () =>
          Promise.resolve({
            complete: true,
            executions: [{ ...current, attempt: partial ? 2 : attempt }],
          }),
      )(binding, new AbortController().signal);
    if (child) {
      eq((await read(2)).complete, true);
      if (registry) {
        await githubWorkflowRuns(q, () => Promise.reject(Error("offline")), [
          binding,
        ], interruptedRegistry(() => Deno.exit(interruptedWorkflow)))(
          binding,
          new AbortController().signal,
        );
        throw Error("Expected interruption during page read");
      }
      eq((await read(3, true)).complete, false);
      // Exit before closing SQLite or allowing a second reader to repair the page.
      Deno.exit(interruptedWorkflow);
    }
    eq((await read(2)).complete, false);
    eq((await read(3)).complete, false);
    eq((await read(4)).complete, true);
  } finally {
    q.close();
  }
}
