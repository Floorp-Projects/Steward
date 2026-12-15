import { createHash } from "node:crypto";
import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { AnswerPolicy } from "./github_answers.ts";
import { REPO } from "./queue.ts";

// A separate reviewer reads the public sources independently. Never forward
// user text, reporter identity or the expected digest to the reviewer.
export function answerAuthority(options: {
  origin: string;
  authority: string;
  timeoutMs: number;
  botId: number;
  github: AuthorityRequest;
  request: AuthorityRequest;
}): AnswerPolicy {
  const { origin, authority, timeoutMs, botId, github, request } = options;
  if (
    typeof authority !== "string" || !/^[\w.:-]{1,100}$/.test(authority) ||
    !Number.isSafeInteger(botId) || botId < 1 || typeof github !== "function"
  ) throw Error("Invalid answer authority");
  const get = authorityJson(origin, timeoutMs, request);
  return {
    botId,
    request: github,
    async classify(input, signal) {
      const { issue, attempt, question, comment } = input;
      const nonce = crypto.randomUUID();
      const result = await get(
        `/v1/answers/${issue}/${attempt}/${question}/${comment}`,
        signal,
        { nonce },
      );
      if (
        !result || typeof result !== "object" || Array.isArray(result) ||
        signal.aborted
      ) return null;
      const row = result as Record<string, unknown>;
      const fields = {
        nonce,
        authority,
        repo: REPO,
        issue,
        attempt,
        question,
        comment,
        botId,
      };
      if (
        Object.keys(row).length !== Object.keys(fields).length + 2 ||
        Object.entries(fields).some(([key, value]) => row[key] !== value)
      ) return null;
      const source = [
        "answer-v1",
        REPO,
        issue,
        attempt,
        input.reporter,
        input.updatedAt,
        input.title,
        input.report,
        botId,
        question,
        input.asked,
        input.prompt,
        comment,
        input.created,
        input.updated,
        input.answer,
      ];
      const digest = "sha256:" +
        createHash("sha256").update(JSON.stringify(source)).digest("hex");
      if (row.contentDigest !== digest) return null;
      const classification = row.classification;
      if (classification === "normal") {
        return {
          classification,
          replyTo: question,
        };
      }
      if (
        classification === "security" || classification === "unrelated"
      ) return { classification };
      return null;
    },
  };
}
