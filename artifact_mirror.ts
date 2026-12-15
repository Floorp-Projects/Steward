import { collectArtifacts, type Target } from "./artifact_import.ts";
import type { ArchiveCapacity, FreeBytes } from "./artifact_capacity.ts";
import type { Copy } from "./snapshot.ts";

// Optional independent collector contract. No upstream URL, filename or
// redirect from a run or report participates in selecting the destination.
export async function collectMirror(
  copy: Copy,
  target: Target & { capacity: ArchiveCapacity; timeoutMs: number },
  directory: string,
  origin: string,
  signal: AbortSignal,
  request: (req: Request) => Promise<Response> = fetch,
  measure?: FreeBytes,
) {
  try {
    const url = new URL(origin);
    if (
      url.protocol !== "https:" || url.origin !== origin || !target.capacity ||
      target.timeoutMs === undefined
    ) return null;
    const selected = { ...target };
    const base = origin + "/artifacts/" + selected.repository + "/" +
      selected.run + "/" + selected.attempt + "/";
    return await collectArtifacts(
      copy,
      selected,
      directory,
      async (id, stop, bytes) => {
        const path = base + id + ".zip";
        const result = await request(
          new Request(path, {
            signal: stop,
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            headers: {
              accept: "application/zip, application/octet-stream",
              "accept-encoding": "identity",
            },
          }),
        );
        const h = result.headers;
        const length = h.get("content-length");
        if (
          stop.aborted || result.status !== 200 || result.redirected ||
          (result.url && result.url !== path) || h.has("content-range") ||
          (h.has("content-encoding") &&
            h.get("content-encoding") !== "identity") ||
          !/^application\/(zip|octet-stream)$/i.test(
            h.get("content-type") ?? "",
          ) ||
          (length !== null && length !== String(bytes))
        ) {
          void result.body?.cancel().catch(() => {});
          return null;
        }
        return result.body;
      },
      signal,
      measure,
    );
  } catch {
    return null;
  }
}
