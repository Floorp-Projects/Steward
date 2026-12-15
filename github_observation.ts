import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import { REPO } from "./queue.ts";
import { timestamp } from "./github_time.ts";
import type { confirmOwnTransition } from "./github_transitions.ts";

export type ObservationOptions = {
  origin: string;
  authority: string;
  timeoutMs: number;
  botId: number;
  github: AuthorityRequest;
  request: AuthorityRequest;
};

// Bind each independent observation to one outstanding GET. Only public
// identifiers go in the path. Never supply the expected outcome.
export function githubObservation(options: ObservationOptions) {
  const { origin, authority, timeoutMs, botId, github, request } = options;
  if (
    typeof authority !== "string" || !/^[\w.:-]{1,100}$/.test(authority) ||
    !Number.isSafeInteger(botId) || botId < 1 || typeof github !== "function" ||
    typeof request !== "function"
  ) throw Error("Invalid GitHub observer");
  const get = authorityJson(origin, timeoutMs, request);
  return async (
    path: string,
    signal: AbortSignal,
    identifiers: Record<string, number>,
    keys: string[],
  ) => {
    if (
      Object.values(identifiers).some((n) => !Number.isSafeInteger(n) || n < 1)
    ) return null;
    const nonce = crypto.randomUUID();
    const result = await get(path, signal, { nonce });
    if (
      !result || typeof result !== "object" || Array.isArray(result) ||
      signal.aborted
    ) return null;
    const row = result as Record<string, unknown>;
    const fields = { nonce, authority, repo: REPO, botId, ...identifiers };
    if (
      Object.keys(row).length !== Object.keys(fields).length + keys.length ||
      Object.entries(fields).some(([key, value]) => row[key] !== value) ||
      keys.some((key) => !Object.hasOwn(row, key))
    ) return null;
    return row;
  };
}

export function transitionAuthority(
  options: ObservationOptions,
): Parameters<typeof confirmOwnTransition>[2] {
  const observe = githubObservation(options);
  const { github: request, botId } = options;
  return {
    request,
    botId,
    async latest(issue, signal) {
      const row = await observe("/v1/transitions/latest/" + issue, signal, {
        issue,
      }, ["action", "event", "updatedAt"]);
      if (!row) return null;
      const { event, action, updatedAt } = row;
      if (
        typeof event !== "number" || !Number.isSafeInteger(event) ||
        event < 1 ||
        (action !== "closed" && action !== "reopened") || !timestamp(updatedAt)
      ) return null;
      return { repo: REPO, issue, botId, event, action, updatedAt };
    },
  };
}
