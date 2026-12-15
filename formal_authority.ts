import { createHash } from "node:crypto";
import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import { type ActorDirectory, actorIndex } from "./formal_actors.ts";
import type { FormalInputs } from "./formal_sources.ts";
import { REPO } from "./queue.ts";
function shape(v: unknown, keys: string[]): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k));
}
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

// Normalized, read-only decisions from an independent QA authority. An event
// ID is required for withdrawal. No PR or workflow body can provide approval.
export function formalAuthority(
  config: {
    authority: string;
    origin: string;
    maxAgeMs: number;
    timeoutMs: number;
    request?: AuthorityRequest;
  },
): Required<Pick<FormalInputs, "actors" | "pullState">> {
  const { authority, origin, maxAgeMs, timeoutMs, request } = config;
  if (
    typeof authority !== "string" || !/^[-\w.:]{1,100}$/.test(authority) ||
    !positive(maxAgeMs) || maxAgeMs > 2147483647
  ) throw Error("Invalid QA authority");
  const get = authorityJson(origin, timeoutMs, request);
  async function read(
    issue: number,
    kind: "actors" | "pull",
    signal: AbortSignal,
  ) {
    if (!positive(issue) || signal.aborted) return null;
    const nonce = crypto.randomUUID(), start = performance.now();
    const result = await get("/v1/qa/" + issue + "/" + kind, signal, { nonce });
    if (
      !shape(result, [
        "authority",
        "repo",
        "issue",
        "nonce",
        "observed",
        "expires",
        "value",
      ]) ||
      result.authority !== authority || result.repo !== REPO ||
      result.issue !== issue || result.nonce !== nonce ||
      !positive(result.observed) || !positive(result.expires)
    ) return null;
    const now = Date.now();
    const validUntil = Math.min(result.expires, result.observed + maxAgeMs);
    if (
      signal.aborted || result.observed > now || validUntil <= now ||
      performance.now() - start >= maxAgeMs
    ) return null;
    return { validUntil, value: result.value };
  }
  return {
    async actors(issue, signal) {
      const result = await read(issue, "actors", signal);
      if (!result || !shape(result.value, ["revision", "bindings"])) {
        return null;
      }
      const { revision, bindings } = result.value;
      if (
        !Array.isArray(bindings) ||
        !bindings.every((b) => shape(b, ["role", "handle", "actor"]))
      ) return null;
      const directory = {
        issue,
        revision,
        bindings,
        expiresAt: result.validUntil,
      } as ActorDirectory;
      try {
        await actorIndex(issue, directory);
        if (signal.aborted || Date.now() >= result.validUntil) return null;
        // Even identical aliases must be reapproved after changing authorities.
        directory.revision = "sha256:" +
          createHash("sha256").update(
            JSON.stringify([origin, authority, revision]),
          ).digest("hex");
        return directory;
      } catch {
        return null;
      }
    },
    async pullState(issue, signal) {
      const result = await read(issue, "pull", signal);
      if (!result) return null;
      const { value, validUntil } = result;
      const keys = ["pr", "sha", "complete", "status"];
      if (!shape(value, keys) && !shape(value, [...keys, "eventId"])) {
        return null;
      }
      const { pr, sha, status, eventId } = value;
      if (
        !positive(pr) || value.complete !== true || typeof sha !== "string" ||
        !/^[a-f0-9]{40}$/.test(sha)
      ) return null;
      const subject = {
        repo: REPO,
        pr,
        sha,
        issue,
        complete: true,
        validUntil,
      } as const;
      if (
        (status === "clear" || status === "merged") &&
        !Object.hasOwn(value, "eventId")
      ) return { ...subject, status };
      if (
        (status === "conflict" || status === "changes-requested") &&
        positive(eventId)
      ) return { ...subject, status, eventId };
      return null;
    },
  };
}
