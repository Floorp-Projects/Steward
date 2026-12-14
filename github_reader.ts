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

function issueState(issue: number, bytes: Uint8Array): IssueState {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new IssueReadError("invalid_response");
  }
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

async function load(issue: number, signal: AbortSignal, request: typeof fetch) {
  const url = repository + "/issues/" + issue;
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
    return issueState(issue, bytes.subarray(0, offset));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader?.releaseLock();
  }
}

export async function readIssue(
  issue: number,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<IssueState> {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new IssueReadError("invalid_issue");
  }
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
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Timeout", "TimeoutError")),
    10_000,
  );
  try {
    return await Promise.race([
      interrupted.promise,
      load(issue, combined, request),
    ]);
  } catch (error) {
    if (combined.aborted) throw stopped();
    if (error instanceof IssueReadError) throw error;
    throw new IssueReadError("network");
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", abort);
  }
}
