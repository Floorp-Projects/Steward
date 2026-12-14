import { beforeDeadline } from "./service_deadline.ts";
import { REPO } from "./queue.ts";
import { readBoundedBody } from "./webhook_body.ts";
const api = "https://api.github.com/repos/" + REPO;
const media = /^application\/(?:vnd\.github\+)?json(?:\s*;\s*charset=utf-8)?$/i;
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete GitHub response");
}
export type GitHubTransport = (req: Request) => Promise<Response>;
export async function bounded<T>(
  perform: (signal: AbortSignal) => Promise<T>,
  stop?: AbortSignal,
) {
  return await beforeDeadline(performance.now() + 10000, perform, stop);
}

// Pass cancellation through the whole exchange, including a stalled response
// body from a transport that no longer watches the original request signal.
export function readGithubJson(
  request: GitHubTransport,
  path: string,
  stop: AbortSignal,
) {
  return githubJson(request, path, "GET", undefined, stop);
}

export async function githubJson(
  request: GitHubTransport,
  path: string,
  method: "GET" | "POST" = "GET",
  data?: object,
  stop?: AbortSignal,
) {
  return (await exchange(request, path, method, data, stop, false)).value;
}

// Pagination is limited to read-only calls; consumers must validate the
// relation metadata and build subsequent paths from their own parameters.
export function readGithubPage(
  request: GitHubTransport,
  path: string,
  stop: AbortSignal,
) {
  return exchange(request, path, "GET", undefined, stop, true);
}
async function exchange(
  request: GitHubTransport,
  path: string,
  method: "GET" | "POST",
  data: object | undefined,
  stop: AbortSignal | undefined,
  paged: boolean,
) {
  const url = api + path;
  requireMatch(path.startsWith("/") && new URL(url).href === url);
  return await bounded(async (signal) => {
    let response: Response | undefined;
    try {
      const headers = new Headers({
        Accept: "application/vnd.github+json",
        "User-Agent": "Floorp-Steward",
      });
      if (data) headers.set("Content-Type", "application/json");
      const req = new Request(url, {
        method,
        headers,
        body: data && JSON.stringify(data),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      });
      response = await request(req);
      requireMatch(
        response.status === (method === "POST" ? 201 : 200) &&
          !response.redirected && (!response.url || response.url === url) &&
          (paged || !response.headers.has("link")) && response.body &&
          media.test(response.headers.get("content-type") ?? ""),
      );
      // Bound decoded bytes, including responses whose size is not announced.
      const input = new Request(url, {
        method: "POST",
        body: response.body,
        signal,
      });
      const bytes = await readBoundedBody(input, 2 ** 20, 10000, media);
      requireMatch(typeof bytes !== "number");
      const value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ) as unknown;
      return { value, link: response.headers.get("link") };
    } finally {
      if (!response?.bodyUsed) void response?.body?.cancel().catch(() => {});
    }
  }, stop);
}
