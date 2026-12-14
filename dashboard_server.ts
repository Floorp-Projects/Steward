import { workspaceDashboard } from "./workspace_dashboard.ts";

// The compiled shell contains no case data. Only serve Vite's entry point and
// built JS/CSS from the deployment's fixed UI directory, never source maps.
export async function dashboardAsset(req: Request, root = "ui/dist") {
  const url = new URL(req.url);
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  const headers = new Headers({
    "Cache-Control": "no-store",
    // Same-origin form navigation needs the browser's Origin on login/logout.
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
  const fail = (status: number) => new Response(null, { status, headers });
  if (path !== "/index.html" && !/^\/assets\/[\w-]+\.(css|js)$/.test(path)) {
    return fail(404);
  }
  if (url.search) return fail(400);
  if (req.method !== "GET" && req.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD");
    return fail(405);
  }
  try {
    const data = await Deno.readFile(root + path);
    headers.set(
      "Content-Type",
      path.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : path.endsWith(".css")
        ? "text/css; charset=utf-8"
        : "text/html; charset=utf-8",
    );
    headers.set("Content-Length", String(data.byteLength));
    return new Response(req.method === "HEAD" ? null : data, { headers });
  } catch (e) {
    return fail(e instanceof Deno.errors.NotFound ? 404 : 503);
  }
}

type Options = Omit<Parameters<typeof workspaceDashboard>[0], "worker">;
// One handler per HTTPS origin. Use a separate connection to the same SQLite
// queue as monitorRoles. No sandbox driver or demo identity is installed here.
export function dashboardServer(options: Options) {
  const origin = options.origin;
  const api = workspaceDashboard({ ...options, worker: "supervised" });
  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin !== origin) return new Response(null, { status: 403 });
    if (url.pathname === "/api" || url.pathname.startsWith("/auth/")) {
      return await api(req);
    }
    return await dashboardAsset(req);
  };
}
