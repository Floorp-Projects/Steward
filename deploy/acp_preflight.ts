import { devin, runACP } from "../acp.ts";
import { Queue, REPO } from "../queue.ts";

// Run only under the isolated OCI profile with no network or live state.
if (Deno.uid() !== 10001) throw Error("Unexpected worker identity");
const cwd = "/workspace";
await Deno.writeTextFile(cwd + "/prior", "probe", { createNew: true });
const issue = Deno.args.length === 0 ? 900001 : Number(Deno.args[0]);
if (Deno.args.length > 1 || !Number.isSafeInteger(issue) || issue < 1) {
  throw Error("Invalid issue");
}
const q = new Queue();
const boundary = new Error("Intentional stop before inference");
try {
  q.receive({
    action: "opened",
    repository: { full_name: REPO },
    issue: { number: issue, state: "open" },
  });
  const job = q.claim();
  if (job?.issue !== issue) throw Error("Synthetic job not claimed");
  try {
    await runACP(
      q,
      job,
      "triage",
      devin(cwd, "/tmp", "/opt/devin/bin/devin"),
      cwd,
      {
        singleUse: true,
        report: "Synthetic offline preflight",
        criteria: "",
        diff: "",
        evidence: "",
      },
      AbortSignal.timeout(15000),
      () => {
        throw boundary;
      },
    );
    throw Error("Unexpected inference");
  } catch (error) {
    if (error !== boundary) throw error;
  }
  if (!q.sessionPointer(job.issue, "triage")) {
    throw Error("No triage session recorded");
  }
  console.log("issue", job.issue);
  console.log(
    "Test triage claimed; ACP v1 session recorded; stopped before prompt.",
  );
} finally {
  q.close();
}
