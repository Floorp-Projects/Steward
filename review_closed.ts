import {
  configuredInstallation,
  openExistingIntake,
} from "./existing_queue.ts";
import { followupProof } from "./github_reassessment.ts";
import type { GitHubTransport } from "./github_http.ts";
import { REPO, sameClosedTarget } from "./queue.ts";

const usage = { ok: false, error: "usage" } as const;
const held = { ok: false, error: "unconfirmed" } as const;
function positive(value: string) {
  return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

// Private operator tool. Comparisons are not approval records. No command
// creates a review, publishes a proposal or changes the issue's state.
export async function reviewClosed(
  args: string[],
  request: GitHubTransport = fetch,
  installation?: () => number,
) {
  const [path, action, id, comment] = args;
  if (!path) return usage;
  if (action === "list") {
    if (
      args.length !== 2 && (args.length !== 3 || (id !== "0" && !positive(id)))
    ) return usage;
  } else if (action === "target") {
    if (args.length !== 3 || !positive(id)) return usage;
  } else if (
    action !== "compare" || args.length !== 4 || !positive(id) ||
    !positive(comment)
  ) return usage;
  try {
    const q = openExistingIntake(
      path,
      installation?.(),
    );
    try {
      if (q.mode() !== "running") return held;
      if (action === "list") {
        const candidates = q.github.followups.list(Number(id ?? 0)).map((
          { issue, comment, version },
        ) => ({ issue, comment, version }));
        return {
          ok: true,
          repo: REPO,
          candidates,
          next: candidates.length === 100 ? candidates[99].comment : null,
        } as const;
      }
      const issue = Number(id), target = q.closedTarget(issue);
      if (!target) return held;
      if (action === "target") return { ok: true, repo: REPO, target } as const;
      const current = () => {
        const now = q.closedTarget(issue);
        return !!now && sameClosedTarget(target, now);
      };
      const followup = await followupProof(
        q,
        target,
        Number(comment),
        (req) => {
          if (req.method !== "GET" || !current()) {
            throw Error("Review invalidated");
          }
          return request(req);
        },
      );
      if (!followup || !current()) return held;
      return { ok: true, repo: REPO, target, followup } as const;
    } finally {
      q.close();
    }
  } catch {
    return held;
  }
}
if (import.meta.main) {
  const result = await reviewClosed(Deno.args, fetch, configuredInstallation);
  if (result.ok) console.log(JSON.stringify(result));
  else {
    console.error(JSON.stringify(result));
    Deno.exitCode = 1;
  }
}
