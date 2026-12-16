import { report, verify } from "./trial_repair.ts";
import { runACP } from "../acp.ts";
import { Queue, REPO } from "../queue.ts";

// Fixed, synthetic one-turn probe only. Standard I/O is the ACP channel.
if (Deno.uid() !== 10001 || Deno.args.length !== 1) {
  throw Error("Unexpected context");
}
const issue = Number(Deno.args[0]);
if (!Number.isSafeInteger(issue) || issue < 1) throw Error("Invalid issue");
const q = new Queue();
const input = Deno.stdout.writable;
const output = Deno.stdin.readable;
try {
  q.receive({
    action: "opened",
    repository: { full_name: REPO },
    issue: { number: issue, state: "open" },
  });
  const job = q.claim();
  if (job?.issue !== issue) throw Error("Claim failed");
  const result = await runACP(
    q,
    job,
    "triage",
    {
      input,
      output,
      stop() {
        try {
          Deno.stdin.close();
        } catch { /* Stream may already be closed. */ }
        return Promise.resolve();
      },
    },
    "/workspace",
    { singleUse: true, report, criteria: "", diff: "", evidence: "" },
    AbortSignal.timeout(90000),
  );
  const source = verify(result.text);
  console.error("STEW-VERIFIED " + source);
} finally {
  q.close();
}
