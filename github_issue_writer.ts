import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { IssueWriter } from "./github_transitions.ts";
import { timestamp } from "./github_intake.ts";
import { REPO } from "./queue.ts";
import { exactFields } from "./unique_json.ts";

function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
function operation(key: string) {
  const parts = /^Floorp\/github\/([1-9]\d{0,15})\/([1-9]\d{0,15})$/.exec(key);
  if (!parts || !positive(Number(parts[1])) || !positive(Number(parts[2]))) {
    return null;
  }
  return {
    issue: Number(parts[1]),
    path: "/v1/github/" + REPO + "/transitions/" + parts[1] + "/" + parts[2],
  };
}

// Only for an operator-verified service providing conditional-once semantics.
// No fallback to separate PATCH and comment writes. The POST response is
// never proof of delivery or absence, including a rejection or timeout.
export function githubIssueWriter(
  origin: string,
  botId: number,
  request: AuthorityRequest,
  timeoutMs = 10000,
): IssueWriter {
  if (!positive(botId) || typeof request !== "function" || timeoutMs > 10000) {
    throw Error("Invalid issue writer");
  }
  const exchange = authorityJson(origin, timeoutMs, request);
  const writer: IssueWriter = {
    authority: origin,
    botId,
    guarantee: "conditional-once",
    async change(intent, signal) {
      const op = operation(intent.key);
      if (
        !op || op.issue !== intent.issue || intent.repo !== REPO ||
        intent.botId !== botId || intent.authority !== origin
      ) throw Error("Issue writer mismatch");
      await exchange(op.path, signal, { data: { intent } });
      return "submitted";
    },
    async inspect(key, signal) {
      const op = operation(key);
      if (!op) return null;
      const nonce = crypto.randomUUID();
      const row = await exchange(op.path, signal, { nonce });
      if (
        !exactFields(row, [
          "nonce",
          "key",
          "digest",
          "event",
          "comment",
          "updatedAt",
          "botId",
          "authority",
        ]) ||
        row.nonce !== nonce || row.key !== key || row.botId !== botId ||
        row.authority !== origin ||
        typeof row.digest !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(row.digest) ||
        !positive(row.event) || !positive(row.comment) ||
        !timestamp(row.updatedAt)
      ) return null;
      return {
        key,
        digest: row.digest,
        event: row.event,
        comment: row.comment,
        updatedAt: row.updatedAt,
      };
    },
  };
  return Object.freeze(writer);
}
