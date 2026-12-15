import { DatabaseSync } from "node:sqlite";
import {
  IssueReadError,
  type IssueState,
  readReviewedIssue,
} from "./github_reader.ts";
import { pendingActions, pendingIntake, timestamp } from "./github_intake.ts";
import type { Queue } from "./queue.ts";
import {
  checkInstallation,
  configuredInstallation,
  openExistingIntake,
  requireIntakeSchema,
} from "./existing_queue.ts";

type ReviewQueue = {
  github: Pick<
    Queue["github"],
    | "list"
    | "get"
    | "confirm"
    | "earlyClosureTarget"
    | "stageClosure"
    | "matchesClosure"
  >;
};
const pageSize = 100;
const invalid = { ok: false, error: "usage" } as const;
const stale = { ok: false, error: "stale" } as const;
const database = { ok: false, error: "database" } as const;

function positive(value: string) {
  return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

// A public comparison value for the operator, not an authorization credential.
function reference(
  s: IssueState,
  revision: number,
  digest: string,
  closedAt?: string,
) {
  return [
    s.issue,
    revision,
    s.state,
    s.assigned ? "assigned" : "unassigned",
    s.updatedAt,
    s.author,
    digest,
    ...(closedAt ? [closedAt] : []),
  ].join("/");
}

function parse(args: readonly string[]) {
  const [command, arg, version] = args;
  if ((command === "list" || command === "list-manual") && args.length <= 2) {
    if (args.length === 2 && arg !== "0" && !positive(arg)) return null;
    return {
      command: "list",
      manualOnly: command === "list-manual",
      after: Number(arg ?? 0),
    } as const;
  }
  if (
    command === "quarantine" && args.length === 3 && positive(arg) &&
    positive(version)
  ) {
    return { command, issue: Number(arg), revision: Number(version) } as const;
  }
  if (args.length !== 2) return null;
  if ((command === "inspect" || command === "check-closure") && positive(arg)) {
    return { command, issue: Number(arg) } as const;
  }
  if (command !== "accept" || arg.length > 180) return null;
  const parts = arg.split("/");
  const [issue, revision, state, assigned, updatedAt, author, digest] = parts;
  if (
    (parts.length !== 7 &&
      !(parts.length === 8 && state === "closed" && timestamp(parts[7]) &&
        parts[7] <= updatedAt)) ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) ||
    !positive(issue) || !positive(revision) ||
    !["open", "closed"].includes(state) ||
    !["assigned", "unassigned"].includes(assigned) ||
    !timestamp(updatedAt) || !["User", "Bot", "other"].includes(author)
  ) return null;
  return {
    command,
    issue: Number(issue),
    revision: Number(revision),
    ref: arg,
  } as const;
}

function confirmed(result: ReturnType<ReviewQueue["github"]["confirm"]>) {
  if (result === "stale" || result === "stopping") {
    return { ok: false, error: result } as const;
  }
  return { ok: true, result } as const;
}

export async function reviewIntake(
  q: ReviewQueue,
  args: readonly string[],
  request: typeof fetch = fetch,
  signal: AbortSignal = new AbortController().signal,
) {
  const op = parse(args);
  if (!op) return invalid;
  try {
    if (op.command === "list") {
      return listPage(q.github.list(pageSize, op.after, op.manualOnly));
    }
    const { issue } = op;
    if (op.command === "check-closure") {
      const target = q.github.earlyClosureTarget(issue);
      if (!target || signal.aborted) return stale;
      const { state, closedAt } = await readReviewedIssue(
        issue,
        signal,
        request,
      );
      if (signal.aborted || !q.github.stageClosure(target, state, closedAt)) {
        return stale;
      }
      return {
        ok: true,
        result: "pending-review",
        revision: target.revision + 1,
      } as const;
    }
    const pending = q.github.get(issue);
    if (
      !pending || pending.issue !== issue ||
      !positive(String(pending.revision)) ||
      (op.command !== "inspect" && op.revision !== pending.revision)
    ) return stale;
    const { revision } = pending;
    if (op.command === "quarantine") {
      return confirmed(q.github.confirm(issue, revision, "security"));
    }
    if (pending.action === "private-check") return stale;
    const { state, contentDigest, closedAt } = await readReviewedIssue(
      issue,
      signal,
      request,
    );
    // A new webhook can arrive while the GET is pending.
    const latest = q.github.get(issue);
    if (
      !q.github.matchesClosure(
        issue,
        revision,
        closedAt,
        pending.action === "closure-check",
      ) ||
      !latest || latest.issue !== issue || latest.revision !== revision ||
      (latest.updatedAt !== null &&
        (!timestamp(latest.updatedAt) || state.updatedAt < latest.updatedAt))
    ) {
      return stale;
    }
    const ref = reference(state, revision, contentDigest, closedAt);
    if (op.command === "inspect") {
      return { ok: true, revision, ...state, ref } as const;
    }
    if (op.ref !== ref) return stale;
    // confirm checks the revision again inside the queue transaction.
    return confirmed(
      q.github.confirm(
        issue,
        revision,
        "normal",
        { ...state, closedAt },
        undefined,
        contentDigest,
      ),
    );
  } catch (error) {
    if (error instanceof IssueReadError) {
      if (op.command === "accept" && error.code === "mismatch") return stale;
      return {
        ok: false,
        error: "github",
        code: error.code,
        status: error.status,
      } as const;
    }
    return database;
  }
}

function listPage(rows: ReturnType<typeof pendingIntake>) {
  const pending = rows.slice(0, pageSize).map(
    ({ issue, revision, action, updatedAt, manualReview }) => {
      if (
        !positive(String(issue)) || !positive(String(revision)) ||
        !pendingActions.includes(action) ||
        (updatedAt !== null && !timestamp(updatedAt))
      ) {
        throw Error("Invalid pending record");
      }
      return {
        issue,
        revision,
        action,
        updatedAt,
        ...(manualReview ? { manualReview: true } : {}),
      };
    },
  );
  return {
    ok: true,
    pending,
    next: pending.length === pageSize ? pending.at(-1)!.issue : null,
  } as const;
}

function readManualPage(path: string, after: number, installation?: number) {
  const info = Deno.lstatSync(path);
  if (!info.isFile || !info.size) throw Error("Missing queue");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    requireIntakeSchema(db);
    checkInstallation(db, installation);
    return listPage(pendingIntake(db, pageSize, after, true));
  } finally {
    db.close();
  }
}

export async function runReview(
  args: string[],
  path: string,
  installation?: () => number,
) {
  const parsed = parse(args);
  if (!parsed) return invalid;
  try {
    if (parsed.command === "list" && parsed.manualOnly) {
      return readManualPage(path, parsed.after, installation?.());
    }
    const q = openExistingIntake(
      path,
      installation?.(),
    );
    try {
      return await reviewIntake(q, args);
    } finally {
      q.close();
    }
  } catch {
    return database;
  }
}

if (import.meta.main) {
  const result = await runReview(
    Deno.args,
    "steward.sqlite",
    configuredInstallation,
  );
  if (result.ok) console.log(JSON.stringify(result));
  else {
    console.error(JSON.stringify(result));
    Deno.exitCode = 1;
  }
}
