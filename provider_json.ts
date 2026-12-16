import { beforeDeadline } from "./service_deadline.ts";
import { parseUniqueJson } from "./unique_json.ts";
import { readBoundedBody } from "./webhook_body.ts";

const json = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
export type Send = (request: Request) => Promise<Response>;

export async function providerJson(
  send: Send,
  url: string,
  stop: AbortSignal,
  body?: URLSearchParams,
) {
  try {
    return await beforeDeadline(performance.now() + 8000, async (signal) => {
      const res = await send(
        new Request(url, {
          method: body ? "POST" : "GET",
          body,
          headers: { accept: "application/json" },
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          signal,
        }),
      );
      try {
        if (
          !res.body || res.status !== 200 || res.redirected ||
          (res.url && res.url !== url) ||
          !json.test(res.headers.get("content-type") ?? "")
        ) throw Error();
        const input = new Request(url, {
          method: "POST",
          body: res.body,
          signal,
        });
        const bytes = await readBoundedBody(input, 262144, 8000, json);
        if (typeof bytes === "number") throw Error();
        const value: unknown = parseUniqueJson(bytes);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw Error();
        }
        return value as Record<string, unknown>;
      } finally {
        if (!res.bodyUsed) void res.body?.cancel().catch(() => {});
      }
    }, stop);
  } catch {
    throw Error("Service request failed");
  }
}
