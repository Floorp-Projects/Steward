import { createHash } from "node:crypto";
import {
  githubObservation,
  type ObservationOptions,
} from "./github_observation.ts";
import type { AnswerPolicy } from "./github_answers.ts";
import { REPO } from "./queue.ts";

// A separate reviewer reads the public sources independently. Never forward
// user text, reporter identity or the expected digest to the reviewer.
export function answerAuthority(options: ObservationOptions): AnswerPolicy {
  const { botId, github } = options;
  const observe = githubObservation(options);
  return {
    botId,
    request: github,
    async classify(input, signal) {
      const { issue, attempt, question, comment } = input;
      const row = await observe(
        `/v1/answers/${issue}/${attempt}/${question}/${comment}`,
        signal,
        { issue, attempt, question, comment },
        ["classification", "contentDigest"],
      );
      if (!row) return null;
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
