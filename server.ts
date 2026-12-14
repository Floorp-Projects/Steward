import { Queue } from "./queue.ts";
import { defaults, key, MockGVisor, Worker } from "./worker.ts";
import { google } from "./controls.ts";
import { dashboardApi } from "./dashboard.ts";
import { opened, sample } from "./demo.ts";

export function demoServer() {
  const q = new Queue();
  const worker = new Worker(q, new MockGVisor());
  for (const n of [2053, 2170, 2171, 2172, 2173]) q.receive(opened(n));
  worker.stop(worker.start()!, "demo/a", { stage: "qa", sha: sample.sha });
  worker.stop(worker.start()!, "demo/b", {
    stage: "reporter",
    reason: "version",
  });
  worker.stop(worker.start()!, "demo/c", {
    stage: "blocked",
    hold: "spec",
    reason: "spec",
  });
  const active = worker.start()!;
  q.saveSession(active, "investigate", "demo", "demo/d");
  // Fixed local fixture. No identity or privileges accepted from the browser.
  const user = google(
    {
      iss: "https://accounts.google.com",
      aud: "local",
      exp: Date.now() / 1000 + 3600,
      hd: "floorp.app",
      sub: "demo",
      email_verified: true,
    },
    "local",
    new Map([["demo", ["view", "priority", "pause", "resume", "emergency"]]]),
  )!;
  const api = dashboardApi({
    origin: "http://127.0.0.1:8787",
    queue: q,
    worker,
    demo: true,
    identify: () => user,
    sample: () => ({
      generation: key(active),
      usage: { cpu: 0.75, memoryMiB: 1080, diskMiB: 2140, seconds: 345 },
      limits: defaults,
    }),
  });
  const handler = async (req: Request) => {
    const url = new URL(req.url);
    const fail = (status: number) => new Response(null, { status });
    if (url.host !== "127.0.0.1:8787") return fail(403);
    if (url.pathname === "/api") return await api(req);
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    if (path !== "/index.html" && !/^\/assets\/[\w-]+\.(css|js)$/.test(path)) {
      return fail(404);
    }
    try {
      return new Response(await Deno.readFile("ui/dist" + path), {
        headers: {
          "Content-Type": path.endsWith(".js")
            ? "text/javascript"
            : path.endsWith(".css")
            ? "text/css"
            : "text/html; charset=utf-8",
        },
      });
    } catch {
      return fail(404);
    }
  };
  return { handler, q };
}
if (import.meta.main) {
  Deno.serve({ hostname: "127.0.0.1", port: 8787 }, demoServer().handler);
}
