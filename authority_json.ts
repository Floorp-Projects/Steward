import { beforeDeadline } from "./service_deadline.ts";
import { readBoundedBody } from "./webhook_body.ts";

const media = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
export type AuthorityRequest = (req: Request) => Promise<Response>;

// Only for fixed, operator-configured authorities. A caller supplies a
// relative path and a challenge or a decision request, never both.
export function authorityJson(
  origin: string,
  timeoutMs: number,
  request: AuthorityRequest = fetch,
) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" || url.origin !== origin ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
    timeoutMs > 2147483647 || typeof request !== "function"
  ) throw Error("Invalid authority");
  return async function exchange(
    path: string,
    stop: AbortSignal,
    input?: { data: object } | { nonce: string },
  ): Promise<unknown> {
    try {
      return await beforeDeadline(
        performance.now() + timeoutMs,
        async (signal) => {
          const target = origin + path;
          const dest = new URL(target);
          if (
            !path.startsWith("/") || dest.origin !== origin ||
            dest.href !== target
          ) return null;
          const data = input && "data" in input ? input.data : undefined;
          const headers = new Headers({
            accept: "application/json",
            "accept-encoding": "identity",
          });
          if (input && "nonce" in input) {
            headers.set("X-Steward-Nonce", input.nonce);
          }
          if (data) headers.set("content-type", "application/json");
          const response = await request(
            new Request(target, {
              method: data ? "POST" : "GET",
              body: data ? JSON.stringify(data) : undefined,
              headers,
              redirect: "error",
              cache: "no-store",
              credentials: "omit",
              signal,
            }),
          );
          try {
            if (
              signal.aborted || response.status !== 200 ||
              response.redirected ||
              (response.url && response.url !== target) ||
              !response.body || response.headers.has("content-range") ||
              !media.test(response.headers.get("content-type") ?? "")
            ) return null;
            const body = new Request(target, {
              method: "POST",
              signal,
              headers: response.headers,
              body: response.body,
            });
            const bytes = await readBoundedBody(body, 8192, timeoutMs, media);
            if (typeof bytes === "number") return null;
            return JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            );
          } finally {
            if (!response.bodyUsed) {
              void response.body?.cancel().catch(() => {});
            }
          }
        },
        stop,
      );
    } catch {
      return null;
    }
  };
}
