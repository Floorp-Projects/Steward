import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import {
  type Creation,
  decodeCreation,
  type ThreadAuthority,
} from "./discord_creation.ts";
import { exactFields } from "./unique_json.ts";
import { discordId } from "./discord_id.ts";

// Client for an operator-managed journal, never the Discord REST API.
// The executor must enforce the stable per-Issue key across both owners.
export function discordCreationClient(
  origin: string,
  approved: ThreadAuthority["approved"],
  request: AuthorityRequest,
  timeoutMs = 10000,
): ThreadAuthority {
  if (typeof request !== "function" || typeof approved !== "function") {
    throw Error("Missing thread transport or approval");
  }
  const exchange = authorityJson(origin, timeoutMs, request);
  function path(p: Creation) {
    if (
      p.authority !== origin || !Number.isSafeInteger(p.issue) || p.issue < 1 ||
      !decodeCreation({
        issue: p.issue,
        alias: p.thread,
        attempt: p.attempt,
        intent: JSON.stringify(p),
      })
    ) {
      throw Error("Invalid thread reservation");
    }
    return "/v1/discord/threads/" + p.issue + "/attempts/" + p.attempt;
  }
  const client: ThreadAuthority = {
    authority: origin,
    approved,
    timeoutMs,
    guarantee: "exclusive-conditional-create",
    async inspect(intent, signal) {
      const nonce = crypto.randomUUID();
      const row = await exchange(path(intent), signal, { nonce });
      const fields = ["nonce", "state", "intent"];
      if (
        !exactFields(row, fields) && !exactFields(row, [...fields, "threadId"])
      ) return null;
      if (
        row.nonce !== nonce ||
        (row.state === "created") !== Object.hasOwn(row, "threadId")
      ) return null;
      const proof = row.intent;
      if (
        !exactFields(proof, Object.keys(intent)) ||
        Object.entries(intent).some(([k, v]) => proof[k] !== v)
      ) return null;
      if (row.state === "created") {
        if (
          !discordId(row.threadId) ||
          [intent.accountId, intent.channelId, intent.guildId].includes(
            row.threadId,
          )
        ) return null;
        return { ...intent, state: "created", threadId: row.threadId };
      }
      if (row.state !== "available" && row.state !== "fenced") return null;
      return { ...intent, state: row.state };
    },
    async createOnce(intent, signal) {
      // Only inspect can confirm creation or a permanent fence.
      await exchange(path(intent), signal, { data: { intent } });
    },
  };
  return Object.freeze(client);
}
