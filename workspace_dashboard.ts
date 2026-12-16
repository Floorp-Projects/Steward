import { dashboardApi } from "./dashboard.ts";
import {
  verifyWorkspaceSession,
  type WorkspaceLogin,
} from "./workspace_identity.ts";

export interface WorkspaceProvider {
  audience: string;
  // Only approved, server-side sources supply public keys, membership and grants.
  keys: (signal: AbortSignal) => ReturnType<WorkspaceLogin["keys"]>;
  directory: () => WorkspaceLogin["directory"];
  // The deployment provides its own single-use code exchange. No access or
  // refresh credentials are accepted by the dashboard.
  exchange: (
    input: Readonly<{
      code: string;
      verifier: string;
      redirectUri: string;
      audience: string;
    }>,
    signal: AbortSignal,
  ) => Promise<string>;
}
type Options = Omit<Parameters<typeof dashboardApi>[0], "identify" | "demo"> & {
  provider: WorkspaceProvider;
  loginSeconds: number;
  sessionSeconds: number;
  timeoutMs: number;
};
const pendingName = "__Host-steward-login",
  activeName = "__Host-steward-session";
const encoding = { alphabet: "base64url", omitPadding: true } as const;
const random = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64(encoding);
const now = () => Math.floor(Date.now() / 1000);
function cookie(req: Request, name: string) {
  const values = req.headers.get("cookie")?.split(";").map((c) => c.trim())
    .filter((c) => c.startsWith(name + "="));
  if (values?.length !== 1) return "";
  const value = values[0].slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : "";
}
function set(name: string, value: string, seconds: number) {
  return name + "=" + value +
    "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds;
}
type Login = {
  state: string;
  nonce: string;
  verifier: string;
  expires: number;
  exchange?: AbortController;
};
type Session = { subject: string; expires: number };
const callback = "/auth/callback";
const privateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};
function reply(status: number, location?: string) {
  const headers = new Headers(privateHeaders);
  if (location) headers.set("Location", location);
  return new Response(null, { status, headers });
}

// This navigation can happen before the dashboard is loaded. Keep a way
// back even when the identity provider or directory is unavailable. Never
// echo callback parameters, the provider's error, or an account identifier.
function loginFailure(status: 403 | 503 = 403) {
  const headers = new Headers(privateHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  const message = status === 503
    ? "現在、認証サービスを利用できません。しばらくしてからもう一度お試しください。"
    : "管理画面に戻り、floorp.app のアカウントで再度ログインしてください。繰り返し失敗する場合は、管理者に閲覧権限の確認を依頼してください。";
  return new Response(
    `<!doctype html><html lang="ja"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ログインできませんでした | Floorp Steward</title>
    <style>body{font:1rem/1.8 system-ui,sans-serif;margin:12vh auto;padding:0 1.5rem;max-width:36rem;color:#1e293b}h1{font-size:1.4rem}a{display:inline-block;padding:.6rem 0;color:#164d91}</style>
    </head><body><main><p>Floorp Steward</p>
    <h1>ログインできませんでした</h1><p>${message}</p>
    <a href="/">管理画面に戻る</a></main></body></html>`,
    { status, headers },
  );
}

// Single HTTPS dashboard process. A restart discards both pending logins and
// sessions. Directory membership is resolved again on each API operation.
export function workspaceDashboard(options: Options) {
  return workspaceRoutes(options);
}
// Isolated identity check. There is no queue, API or active session in this mode.
type IdentityCheck = Pick<
  Options,
  "origin" | "provider" | "loginSeconds" | "timeoutMs"
>;
export function workspaceLoginCheck(options: IdentityCheck) {
  const { origin, provider, loginSeconds, timeoutMs } = options;
  return workspaceRoutes({
    origin,
    provider,
    loginSeconds,
    timeoutMs,
    sessionSeconds: 1,
  });
}
function workspaceRoutes(
  options: Options | (IdentityCheck & { sessionSeconds: number }),
) {
  const { origin, provider, loginSeconds, sessionSeconds, timeoutMs } = options;
  const { audience } = provider;
  if (
    !audience.trim() ||
    ![loginSeconds, sessionSeconds, timeoutMs].every((n) =>
      Number.isSafeInteger(n) && n > 0
    ) ||
    timeoutMs > 2_147_483_647 || !origin.startsWith("https://") ||
    new URL(origin).origin !== origin
  ) throw Error("Invalid workspace options");
  const redirectUri = origin + callback;
  const pending = new Map<string, Login>(),
    sessions = new Map<string, Session>();
  function cancelLogin(id: string) {
    const login = pending.get(id);
    pending.delete(id);
    login?.exchange?.abort();
  }
  function prune() {
    const t = now();
    for (const [id, l] of pending) if (l.expires <= t) cancelLogin(id);
    for (const [id, s] of sessions) if (s.expires <= t) sessions.delete(id);
  }
  const api = "queue" in options
    ? dashboardApi({
      ...options,
      demo: false,
      identify(req) {
        const id = cookie(req, activeName), s = sessions.get(id);
        if (!s || s.expires <= now()) return null;
        const grants = provider.directory().get(s.subject);
        if (!grants) {
          sessions.delete(id);
          return null;
        }
        return { id: "google/" + s.subject, grants: [...grants] };
      },
    })
    : null;
  async function start(req: Request) {
    cancelLogin(cookie(req, pendingName));
    if (pending.size >= 128) return reply(429);
    const login = {
      state: random(),
      nonce: random(),
      verifier: random(),
      expires: now() + loginSeconds,
    };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(login.verifier),
    );
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: audience,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email",
      hd: "floorp.app",
      state: login.state,
      nonce: login.nonce,
      code_challenge_method: "S256",
      code_challenge: new Uint8Array(digest).toBase64(encoding),
    }).toString();
    const id = random();
    pending.set(id, login);
    const res = reply(303, url.href);
    res.headers.append("Set-Cookie", set(pendingName, id, loginSeconds));
    return res;
  }
  async function finish(req: Request, url: URL) {
    const id = cookie(req, pendingName), login = pending.get(id);
    const codes = url.searchParams.getAll("code"),
      states = url.searchParams.getAll("state");
    if (
      !login || login.exchange || states.length !== 1 ||
      states[0] !== login.state
    ) {
      return loginFailure();
    }
    if (
      codes.length !== 1 || !codes[0].trim() || codes[0].length > 4096 ||
      url.searchParams.has("error")
    ) {
      cancelLogin(id);
      return loginFailure();
    }
    // Claim synchronously. Keep the attempt reachable by logout and a
    // replacement login until the last await, even during a slow exchange.
    const controller = new AbortController();
    login.exchange = controller;
    const signal = AbortSignal.any([controller.signal, req.signal]);
    const current = () =>
      !signal.aborted && pending.get(id) === login && login.expires > now();
    const expiry = Promise.withResolvers<null>();
    const interrupted = () => expiry.resolve(null);
    signal.addEventListener("abort", interrupted, { once: true });
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(timeoutMs, login.expires * 1000 - Date.now()),
    );
    try {
      if (!current()) return loginFailure();
      const authenticate = async () => {
        const signed = await provider.exchange(
          Object.freeze({
            code: codes[0],
            verifier: login.verifier,
            redirectUri,
            audience,
          }),
          signal,
        );
        if (!current()) return null;
        return await verifyWorkspaceSession(signed, {
          audience,
          nonce: login.nonce,
          keys: () => provider.keys(signal),
          directory: provider.directory(),
          consumeNonce: (nonce) => current() && nonce === login.nonce,
        });
      };
      const result = await Promise.race([authenticate(), expiry.promise]);
      if (!result || !current()) return loginFailure();
      if (!api) {
        const checked = reply(204);
        checked.headers.append("Set-Cookie", set(pendingName, "", 0));
        return checked;
      }
      const subject = result.subject;
      if (!provider.directory().get(subject)?.includes("view")) {
        return loginFailure();
      }
      const t = now(), expires = Math.min(result.expires, t + sessionSeconds);
      if (expires <= t) return loginFailure();
      const handle = random();
      sessions.delete(cookie(req, activeName));
      sessions.set(handle, { subject, expires });
      const res = reply(303, "/");
      res.headers.append("Set-Cookie", set(pendingName, "", 0));
      res.headers.append(
        "Set-Cookie",
        set(activeName, handle, expires - t),
      );
      return res;
    } catch {
      return loginFailure(503);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupted);
      pending.delete(id);
    }
  }
  return async (req: Request) => {
    try {
      const url = new URL(req.url);
      if (url.origin !== origin) return reply(403);
      prune();
      if (url.pathname === "/api") {
        if (!api) return reply(404);
        const res = await api(req);
        res.headers.set("X-Steward-Workspace", "1");
        return res;
      }
      if (url.pathname === callback) {
        return req.method === "GET" ? await finish(req, url) : reply(405);
      }
      if (url.search) return reply(400);
      if (url.pathname !== "/auth/login" && url.pathname !== "/auth/logout") {
        return reply(404);
      }
      if (req.method !== "POST") return reply(405);
      if (req.headers.get("Origin") !== origin) return reply(403);
      if (url.pathname === "/auth/login") return await start(req);
      sessions.delete(cookie(req, activeName));
      cancelLogin(cookie(req, pendingName));
      const res = reply(303, "/");
      for (const name of [activeName, pendingName]) {
        res.headers.append("Set-Cookie", set(name, "", 0));
      }
      return res;
    } catch {
      return reply(503);
    }
  };
}
