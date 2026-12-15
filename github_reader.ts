import { parseUniqueJson } from "./unique_json.ts";
import { createHash } from "node:crypto";
import { timestamp } from "./github_time.ts";
import { REPO } from "./queue.ts";

export type IssueState = {
  issue: number;
  state: "open" | "closed";
  assigned: boolean;
  updatedAt: string;
  author: "User" | "Bot" | "other";
};

type Failure =
  | "invalid_issue"
  | "http"
  | "redirect"
  | "network"
  | "timeout"
  | "aborted"
  | "too_large"
  | "invalid_response"
  | "mismatch"
  | "pull_request";
export class IssueReadError extends Error {
  constructor(readonly code: Failure, readonly status?: number) {
    super("GitHub issue read failed: " + code);
    this.name = "IssueReadError";
  }
}

const repository = "https://api.github.com/repos/" + REPO;
const limit = 2 ** 20;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function issueState(issue: number, data: unknown): IssueState {
  if (!record(data)) throw new IssueReadError("invalid_response");
  if (data.number !== issue || data.repository_url !== repository) {
    throw new IssueReadError("mismatch");
  }
  if (Object.hasOwn(data, "pull_request")) {
    throw new IssueReadError("pull_request");
  }
  const { state, updated_at: updatedAt, user, assignee, assignees } = data;
  if (
    (state !== "open" && state !== "closed") ||
    typeof updatedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(updatedAt) ||
    !Number.isFinite(Date.parse(updatedAt)) ||
    new Date(updatedAt).toISOString() !== updatedAt.replace("Z", ".000Z") ||
    (assignee != null && !record(assignee)) ||
    !Array.isArray(assignees) || !assignees.every(record)
  ) throw new IssueReadError("invalid_response");
  const type = record(user) ? user.type : undefined;
  return {
    issue,
    state,
    assigned: assignee != null || assignees.length > 0,
    updatedAt,
    author: type === "User" || type === "Bot" ? type : "other",
  };
}

// A timeline lookup may overlap reassignment, a second state change or
// an edit sharing the same timestamp. Compare only case-relevant fields.
export function unchangedTransition(
  issue: number,
  before: unknown,
  after: unknown,
) {
  if (!record(before) || !record(after)) return false;
  const a = issueState(issue, before), b = issueState(issue, after);
  if (
    a.state !== b.state || a.updatedAt !== b.updatedAt || a.assigned ||
    b.assigned ||
    before.closed_at !== after.closed_at || before.title !== after.title ||
    before.body !== after.body
  ) return false;
  for (const field of ["user", "closed_by"]) {
    const left = before[field], right = after[field];
    if (left === right) continue;
    if (
      !record(left) || !record(right) || left.id !== right.id ||
      left.type !== right.type
    ) return false;
  }
  return true;
}

async function load(
  url: string,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<unknown> {
  const response = await request(url, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "Floorp-Steward",
    },
  });
  const reader = response.body?.getReader();
  const cancel = () => {
    void reader?.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (
      response.redirected || (response.url && response.url !== url) ||
      (response.status >= 300 && response.status < 400)
    ) throw new IssueReadError("redirect");
    if (response.status !== 200) {
      throw new IssueReadError("http", response.status);
    }
    const media = response.headers.get("content-type")?.split(";")[0].trim()
      .toLowerCase();
    if (
      !reader ||
      (media !== "application/json" && media !== "application/vnd.github+json")
    ) {
      throw new IssueReadError("invalid_response");
    }
    const size = response.headers.get("content-length");
    if (size !== null && !/^\d+$/.test(size)) {
      throw new IssueReadError("invalid_response");
    }
    if (Number(size) > limit) throw new IssueReadError("too_large");
    // Limit decoded bytes independently of any announced or compressed length.
    const bytes = new Uint8Array(limit);
    let offset = 0;
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.length > limit - offset) throw new IssueReadError("too_large");
      bytes.set(value, offset);
      offset += value.length;
    }
    try {
      return parseUniqueJson(bytes.subarray(0, offset));
    } catch {
      throw new IssueReadError("invalid_response");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader?.releaseLock();
  }
}

async function readJson(
  path: string,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<unknown> {
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const stopped = () =>
    new IssueReadError(
      combined.reason?.name === "TimeoutError" ? "timeout" : "aborted",
    );
  if (combined.aborted) throw stopped();
  // Bound the entire request, even if an injected transport ignores cancellation.
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(stopped());
  combined.addEventListener("abort", abort, { once: true });
  const expiresAt = performance.now() + 10000;
  const expire = () =>
    deadline.abort(new DOMException("Timeout", "TimeoutError"));
  const timer = setTimeout(expire, 10_000);
  try {
    const result = await Promise.race([
      interrupted.promise,
      load(repository + "/" + path, combined, request),
    ]);
    if (performance.now() >= expiresAt) expire();
    if (combined.aborted) throw stopped();
    return result;
  } catch (error) {
    if (combined.aborted) throw stopped();
    if (error instanceof IssueReadError) throw error;
    throw new IssueReadError("network");
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", abort);
  }
}

// Transport only. Each resource reader validates the returned JSON before use.
export async function readMergeParents(
  sha: string,
  signal: AbortSignal,
  request: typeof fetch,
) {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new IssueReadError("invalid_response");
  }
  const data = await readJson("git/commits/" + sha, signal, request);
  if (
    !record(data) || data.sha !== sha || !Array.isArray(data.parents) ||
    data.parents.length !== 2
  ) return null;
  const parents = data.parents.map((parent) =>
    record(parent) ? parent.sha : undefined
  );
  return parents.every((p) =>
      typeof p === "string" && /^[a-f0-9]{40}$/.test(p) && p !== sha
    )
    ? parents as [string, string]
    : null;
}
export async function readPublicGitHub(
  path: `issues/${number}` | `pulls/${number}`,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<unknown> {
  if (typeof path !== "string") throw new IssueReadError("invalid_issue");
  const match = /^(?:issues|pulls)\/([1-9][0-9]*)$/.exec(path);
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new IssueReadError("invalid_issue");
  }
  return await readJson(path, signal, request);
}

export async function readIssue(
  issue: number,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<IssueState> {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new IssueReadError("invalid_issue");
  }
  return issueState(
    issue,
    await readPublicGitHub(`issues/${issue}`, signal, request),
  );
}

// The resource and its metadata were verified, but the report can no
// longer be compared. Keep only the validated metadata for suspension.
export class IncompleteReport extends IssueReadError {
  constructor(readonly state: IssueState) {
    super("invalid_response");
  }
}
function accountId(value: unknown, state: IssueState) {
  if (
    !record(value) || typeof value.id !== "number" ||
    !Number.isSafeInteger(value.id) || value.id <= 0
  ) throw new IncompleteReport(state);
  return value.id;
}

// Resolve metadata and content from one bounded response. Never return the raw report.
export async function readReviewedIssue(
  issue: number,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<{ state: IssueState; contentDigest: string; closedAt?: string }> {
  const data = await readPublicGitHub(`issues/${issue}`, signal, request);
  const state = issueState(issue, data);
  return {
    state,
    contentDigest: manualDigest(state, data),
    closedAt: closureTime(state, data),
  };
}

// Keep the independent classifier's record distinct from our own observation.
// Undefined means metadata-only input. Null means an incomplete report.
export async function readOpeningReport(
  issue: number,
  signal: AbortSignal,
  request: typeof fetch,
) {
  const data = await readPublicGitHub(`issues/${issue}`, signal, request);
  const state = issueState(issue, data);
  const digest = record(data) && !Object.hasOwn(data, "body") &&
      !Object.hasOwn(data, "title")
    ? undefined
    : observedDigest(state, data);
  return { state, digest, closedAt: closureTime(state, data) };
}

function closureTime(state: IssueState, data: unknown) {
  return state.state === "closed" && record(data) &&
      timestamp(data.closed_at) &&
      data.closed_at <= state.updatedAt
    ? data.closed_at
    : undefined;
}

function observedDigest(state: IssueState, data: unknown) {
  try {
    return manualDigest(state, data);
  } catch (error) {
    if (!(error instanceof IncompleteReport)) throw error;
    return null;
  }
}

function manualDigest(state: IssueState, data: unknown) {
  const { issue } = state;
  if (
    !record(data) || typeof data.title !== "string" || !data.title.trim() ||
    !(data.body === null || typeof data.body === "string") ||
    !Array.isArray(data.assignees)
  ) throw new IncompleteReport(state);
  const ids = data.assignees.map((value) => accountId(value, state)).sort((
    a,
    b,
  ) => a - b);
  if (
    new Set(ids).size !== ids.length ||
    (data.assignee != null && !ids.includes(accountId(data.assignee, state)))
  ) throw new IncompleteReport(state);
  return "sha256:" + createHash("sha256").update(JSON.stringify([
    "manual-v1",
    REPO,
    issue,
    accountId(data.user, state),
    state.author,
    ids,
    data.title,
    data.body,
  ])).digest("hex");
}

const pageSize = 20;
export async function readOpenIssues(
  page: number,
  signal: AbortSignal,
  request: typeof fetch,
) {
  if (
    !Number.isSafeInteger(page) || page < 1 || page >= Number.MAX_SAFE_INTEGER
  ) {
    throw new IssueReadError("invalid_issue");
  }
  const data = await readJson(
    `issues?state=open&sort=created&direction=asc&per_page=${pageSize}&page=${page}`,
    signal,
    request,
  );
  if (!Array.isArray(data) || data.length > pageSize) {
    throw new IssueReadError("invalid_response");
  }
  const items: (IssueState & { manualDigest: string | null })[] = [];
  for (const item of data) {
    if (
      !record(item) || typeof item.number !== "number" ||
      !Number.isSafeInteger(item.number) || item.number < 1
    ) {
      throw new IssueReadError("invalid_response");
    }
    if (item.repository_url !== repository) {
      throw new IssueReadError("mismatch");
    }
    if (Object.hasOwn(item, "pull_request")) continue;
    const state = issueState(item.number, item);
    if (state.state !== "open") continue;
    items.push({ ...state, manualDigest: observedDigest(state, item) });
  }
  // Count PRs in pagination. Never follow URLs supplied in response headers.
  return { items, nextPage: data.length === pageSize ? page + 1 : null };
}
