import { createHash } from "node:crypto";
import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { AtomicDraftUpdates } from "./github_pull_request.ts";
import { REPO } from "./queue.ts";
import { exactFields } from "./unique_json.ts";

const digest = (body: string) =>
  createHash("sha256").update(body, "utf8").digest("hex");

// Only an operator-reviewed writer with atomic comparison at the repository.
// The old body can include manual edits. Send its digest, never its text.
export function githubDraftClient(
  origin: string,
  request: AuthorityRequest,
  timeoutMs = 10000,
): AtomicDraftUpdates {
  if (typeof request !== "function" || timeoutMs > 10000) {
    throw Error("Invalid draft client");
  }
  const exchange = authorityJson(origin, timeoutMs, request);
  const client: AtomicDraftUpdates = {
    guarantee: "compare-and-swap",
    async replaceIfUnchanged(expected, replacement, signal) {
      const {
        repo,
        number,
        botId,
        state,
        draft,
        merged,
        base,
        head,
        sha,
        title,
        body,
      } = expected;
      if (
        repo !== REPO || !Number.isSafeInteger(number) || number < 1 ||
        !Number.isSafeInteger(botId) || botId < 1 ||
        state !== "open" || draft !== true || merged !== false ||
        !/^steward\/[1-9][0-9]*$/.test(head) ||
        !/^[0-9a-f]{40}$/.test(sha) || !title || !base || !replacement ||
        !body.isWellFormed() || !replacement.isWellFormed()
      ) throw Error("Invalid draft comparison");
      const nonce = crypto.randomUUID();
      const intent = {
        repo,
        number,
        botId,
        state,
        draft,
        merged,
        base,
        head,
        sha,
        title,
        bodyDigest: digest(body),
        replacementDigest: digest(replacement),
      };
      const row = await exchange("/v1/github/drafts/" + number, signal, {
        data: { nonce, intent, replacement },
      });
      if (
        !exactFields(row, ["nonce", "intent", "state"]) || row.nonce !== nonce
      ) throw Error("Unconfirmed draft update");
      const proof = row.intent;
      if (
        !exactFields(proof, Object.keys(intent)) ||
        Object.entries(intent).some(([k, v]) => proof[k] !== v)
      ) throw Error("Draft acknowledgement mismatch");
      if (row.state === "updated") return { kind: "readback" };
      if (row.state === "fenced-conflict") return { kind: "conflict" };
      throw Error("Unconfirmed draft update");
    },
  };
  return Object.freeze(client);
}
