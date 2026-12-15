import { runACP } from "../acp.ts";
import { Queue, REPO } from "../queue.ts";

// Fixed, synthetic one-turn probe only. Standard I/O is the ACP channel.
if (Deno.uid() !== 10001 || Deno.args.length > 1) {
  throw Error("Unexpected context");
}
const issue = Number(Deno.args[0] ?? "900001");
if (!Number.isSafeInteger(issue) || issue < 1) throw Error("Invalid issue");
const q = new Queue();
const input = Deno.stdout.writable;
const output = Deno.stdin.readable;
const report =
  "Synthetic browser report. After reopening the browser, the sidebar is collapsed instead of remembering the previous expanded state. No data loss or crash. Classify the report using one exact token: UI_STATE, CRASH, or DATA_LOSS. Return only that token.";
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
  if (!result.text.trim()) throw Error("No answer");
  const matches = [
    ...new Set(result.text.match(/\b(?:UI_STATE|CRASH|DATA_LOSS)\b/g) ?? []),
  ];
  if (matches.length !== 1 || matches[0] !== "UI_STATE") {
    throw Error("Unexpected classification");
  }
  console.error(
    "STEW-RESULT UI_STATE",
    result.text.trim() === "UI_STATE" ? "exact" : "extra-text",
  );
} finally {
  q.close();
}
