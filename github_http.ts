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
  stop?.throwIfAborted();
  const controller = new AbortController();
  const expired = Promise.withResolvers<never>();
  const abort = () => expired.reject(Error("GitHub read stopped"));
  stop?.addEventListener("abort", abort, { once: true });
  const signal = stop
    ? AbortSignal.any([stop, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => {
    controller.abort();
    expired.reject(Error("GitHub response timed out"));
  }, 10000);
  try {
    const pending = (async () => await perform(signal))();
    return await Promise.race([pending, expired.promise]);
  } finally {
    stop?.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

export async function githubJson(
  request: GitHubTransport,
  path: string,
  method: "GET" | "POST" = "GET",
  data?: object,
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
          !response.headers.has("link") && response.body &&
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
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ) as unknown;
    } finally {
      if (!response?.bodyUsed) void response?.body?.cancel().catch(() => {});
    }
  });
}
