import { verifyPage } from "./wiki_smoke.ts";
import { floorpCloudId, trackingTransport } from "../atlassian_route.ts";
for (
  const mode of [
    "success",
    "existing",
    "lost-create",
    "wrong-id",
    "changed",
    "lost-edit",
    "wrong-body",
  ]
) {
  Deno.test("FI page smoke: " + mode, async () => {
    const calls: string[] = [], reports: string[] = [];
    let page: Record<string, unknown> = {};
    const send = trackingTransport(
      floorpCloudId,
      "test@example.invalid",
      "fixture",
      async (r) => {
        calls.push(r.method);
        const url = new URL(r.url);
        if (r.method === "GET" && url.searchParams.has("title")) {
          if (url.searchParams.get("space-id") !== "100001") throw Error();
          return Response.json({
            results: mode === "existing" ? [{ id: "41" }] : [],
          });
        }
        if (r.method === "GET") {
          return Response.json({
            ...page,
            ...(mode === "wrong-id" ? { id: "41" } : {}),
            ...(mode === "changed" ? { version: { number: 3 } } : {}),
            ...(mode === "wrong-body" && calls.length === 5
              ? { body: {} }
              : {}),
          });
        }
        const value = await r.json();
        if (
          r.method === "POST" && mode === "lost-create" ||
          r.method === "PUT" && mode === "lost-edit"
        ) throw Error();
        if (
          r.method === "PUT" &&
          (!url.pathname.endsWith("/42") || value.id !== "42" ||
            value.version.number !== 2)
        ) throw Error();
        page = {
          ...page,
          ...value,
          id: "42",
          version: value.version ?? { number: 1 },
          body: { storage: value.body },
        };
        return Response.json(page);
      },
    );
    let success = false;
    try {
      await verifyPage(send, (s) => reports.push(s));
      success = true;
    } catch { /* expected failures asserted below */ }
    const sequence = ["GET", "POST", "GET", "PUT", "GET"];
    const count = mode === "existing"
      ? 1
      : mode === "lost-create"
      ? 2
      : mode === "changed" || mode === "wrong-id"
      ? 3
      : mode === "lost-edit"
      ? 4
      : 5;
    if (
      calls.join() !== sequence.slice(0, count).join() ||
      success !== (mode === "success") ||
      reports.includes("Verified 2") !== success
    ) throw Error("Unexpected operation or result");
  });
}
