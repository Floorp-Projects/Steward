import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { BranchIntent, BranchPolicy } from "./github_branch.ts";
import { validBranchKey, validFence } from "./github_branch_evidence.ts";
import { exactFields } from "./unique_json.ts";
import { REPO } from "./queue.ts";

// A journal shared with the conditional writer. A successful POST is never
// evidence of the live ref. No direct GitHub mutation or fallback is provided.
export function githubBranchClient(
  origin: string,
  approval: BranchPolicy["approval"],
  request: AuthorityRequest,
  timeoutMs = 10000,
): BranchPolicy {
  if (
    typeof approval !== "function" || typeof request !== "function" ||
    timeoutMs > 10000
  ) throw Error("Invalid branch client");
  const exchange = authorityJson(origin, timeoutMs, request);
  function path(intent: BranchIntent) {
    const { issue, operation, key } = intent;
    if (
      intent.authority !== origin || intent.repo !== REPO ||
      !Number.isSafeInteger(issue) || issue < 1 ||
      !Number.isSafeInteger(operation) || operation < 1 ||
      intent.head !== "steward/" + issue ||
      !validBranchKey(intent)
    ) throw Error("Invalid branch reservation");
    return "/v1/github/branches/" + key.slice("Floorp/branch/".length);
  }
  const policy: BranchPolicy = {
    authority: origin,
    guarantee: "atomic-fast-forward",
    approval,
    async publishIfUnchanged(intent, signal) {
      await exchange(path(intent), signal, { data: { intent } });
    },
    async lookup(key, signal, intent) {
      if (key !== intent.key) return null;
      const nonce = crypto.randomUUID();
      const row = await exchange(path(intent), signal, { nonce });
      const fields = ["nonce", "state", "intent"];
      if (
        (!exactFields(row, [...fields, "tip"]) &&
          !exactFields(row, [...fields, "fence"])) || row.nonce !== nonce
      ) return null;
      const proof = row.intent;
      if (
        !exactFields(proof, Object.keys(intent)) ||
        Object.entries(intent).some(([k, v]) => proof[k] !== v)
      ) return null;
      if (row.state === "published" && row.tip === intent.sha) return intent;
      if (row.state === "fenced-absent" && validFence(row.fence)) {
        return { kind: "fenced-absent", intent, fence: row.fence };
      }
      return null;
    },
  };
  return Object.freeze(policy);
}
