import { floorpCloudId, trackingTransport } from "../atlassian_route.ts";
import { parseUniqueJson } from "../unique_json.ts";
type Page = {
  id: string;
  spaceId: string;
  title: string;
  status: string;
  version?: { number: number };
  body?: { storage?: { value: string } };
};
const base = "https://api.atlassian.com/ex/confluence/" + floorpCloudId +
  "/wiki/api/v2/pages";
const spaceId = "100001";
const title = "Floorp Steward 接続試験 2026-12-16 (FI-01)";
const body = (v: number) => ({
  representation: "storage",
  value: "<p>Floorp Steward の接続試験です。実案件への対応は不要です。</p><p>" +
    (v === 1 ? "作成確認" : "編集確認完了") + "</p>",
});
export async function verifyPage(
  send: (r: Request) => Promise<Response>,
  report: (s: string) => void,
) {
  async function call(path: string, method = "GET", value?: object) {
    const res = await send(
      new Request(base + path, {
        method,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(15000),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: value ? JSON.stringify(value) : undefined,
      }),
    );
    report(method + " " + res.status);
    if (
      !res.ok || res.redirected ||
      !res.headers.get("content-type")?.startsWith("application/json")
    ) throw Error();
    return parseUniqueJson(new Uint8Array(await res.arrayBuffer())) as Page;
  }
  const matches = await call(
    "?" + new URLSearchParams({ "space-id": spaceId, title, limit: "2" }),
  ) as unknown as { results: Page[] };
  if (!Array.isArray(matches.results) || matches.results.length !== 0) {
    throw Error();
  }
  const meta = { title, status: "current" };
  const created = await call("", "POST", { ...meta, spaceId, body: body(1) });
  if (!/^[1-9]\d+$/.test(created.id)) throw Error();
  const id = created.id;
  report("Created " + id);
  async function read(version: number) {
    const result = await call("/" + id + "?body-format=storage");
    if (
      result.id !== id || result.spaceId !== spaceId ||
      result.status !== "current" || result.title !== title ||
      result.version?.number !== version ||
      result.body?.storage?.value !== body(version).value
    ) throw Error();
    report("Verified " + version);
  }
  await read(1);
  const updated = await call("/" + id, "PUT", {
    ...meta,
    id,
    version: { number: 2 },
    body: body(2),
  });
  if (updated.id !== id) throw Error();
  await read(2);
}
if (import.meta.main) {
  try {
    const { email, token, cloud } = JSON.parse(
      await new Response(Deno.stdin.readable).text(),
    );
    if (cloud !== floorpCloudId) throw Error();
    await verifyPage(trackingTransport(cloud, email, token), console.log);
  } catch {
    console.error("Incomplete: reconcile before retry");
    Deno.exitCode = 1;
  }
}
