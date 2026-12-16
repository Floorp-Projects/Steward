import {
  workspaceLoginCheck,
  type WorkspaceProvider,
} from "../workspace_dashboard.ts";
import { googleProvider } from "../workspace_google.ts";
const origin = "https://steward.ex.invalid";
function page(ok: boolean, status = 200) {
  const headline = ok
    ? "Google ログインを確認しました"
    : status === 200
    ? "Google ログインの確認"
    : "ログインを確認できませんでした";
  const message = ok
    ? "floorp.app の本人確認が完了しました。管理権限の付与や変更はありません。"
    : status === 200
    ? "floorp.app の Google アカウントを使用してください。"
    : "floorp.app のアカウントで再度お試しください。";
  return new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Floorp Steward</title><style>body{background:#f1f4fa;color:#182541;font:1rem/1.8 system-ui;margin:0}main{max-width:34rem;margin:14vh auto;background:white;padding:clamp(1.5rem,5vw,3rem);border-radius:1.4rem}strong{color:#4351bf}h1{font-size:1.45rem}button{background:#3645b9;color:white;padding:.8rem 1.4rem;border:none;border-radius:.6rem;font:inherit;cursor:pointer}</style><main><strong>Floorp Steward</strong><h1>${headline}</h1><p>${message}</p>${
      ok
        ? ""
        : '<form method="post" action="/auth/login"><button>Google でログイン</button></form>'
    }</main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
export function smoke(
  provider: WorkspaceProvider,
  report: (event: string) => void,
) {
  const verify = workspaceLoginCheck({
    origin,
    provider,
    loginSeconds: 300,
    timeoutMs: 22000,
  });
  const receipts = new Map<string, number>();
  const path = "/auth/check";
  const receipt = "__Host-steward-proof";
  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin !== origin) return new Response(null, { status: 403 });
    if (req.method === "GET" && url.pathname === path && !url.search) {
      const value = req.headers.get("Cookie")?.split(";").map((x) => x.trim())
        .find((x) => x.startsWith(receipt + "="))?.slice(receipt.length + 1);
      const ok = !!value && (receipts.get(value) ?? 0) > Date.now() &&
        receipts.delete(value);
      if (ok) report("Google browser return verified");
      const result = page(ok);
      result.headers.append(
        "Set-Cookie",
        receipt + "=; Max-Age=0; Secure; HttpOnly; SameSite=Lax; Path=/",
      );
      return result;
    }
    if (url.pathname === "/auth/login" && req.method === "POST") {
      return await verify(req);
    }
    if (url.pathname !== "/auth/callback" || req.method !== "GET") {
      return new Response(null, { status: 404 });
    }
    const result = await verify(req);
    if (result.status !== 204) {
      report("Google callback rejected " + result.status);
      return page(false, result.status);
    }
    const id = crypto.randomUUID();
    for (const [key, expires] of receipts) {
      if (expires <= Date.now()) receipts.delete(key);
    }
    receipts.set(id, Date.now() + 30000);
    report("Google OIDC verified");
    const headers = new Headers(result.headers);
    headers.set("Location", path);
    headers.append(
      "Set-Cookie",
      receipt + "=" + id +
        "; Max-Age=30; Secure; HttpOnly; SameSite=Lax; Path=/",
    );
    return new Response(null, { status: 303, headers });
  };
}
if (import.meta.main) {
  try {
    const { audience, secret } = JSON.parse(
      await new Response(Deno.stdin.readable).text(),
    );
    const handler = smoke(
      googleProvider({ origin, audience, secret, directory: () => new Map() }),
      console.log,
    );
    Deno.serve({
      hostname: "127.0.0.1",
      port: 18791,
      onListen: () => console.log("Ready"),
      onError: () => new Response(null, { status: 503 }),
    }, (req) => {
      const url = new URL(req.url);
      if (
        req.headers.get("host") !== "steward.ex.invalid" ||
        req.headers.get("x-forwarded-proto") !== "https"
      ) return new Response(null, { status: 403 });
      return handler(
        new Request(origin + url.pathname + url.search, {
          method: req.method,
          headers: req.headers,
          signal: req.signal,
        }),
      );
    });
  } catch {
    console.error("Login check unavailable");
    Deno.exitCode = 1;
  }
}
