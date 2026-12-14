import { type Principal } from "./controls.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { issuer } from "./testing/workspace.ts";
import {
  workspaceDashboard,
  type WorkspaceProvider,
} from "./workspace_dashboard.ts";
const origin = "https://dashboard.invalid", subject = "synthetic";
function check(value: unknown): asserts value {
  if (!value) throw Error("Workspace flow did not meet the expected condition");
}
const fake = await issuer("local");
function setup() {
  const directory = new Map<string, Principal["grants"]>([[subject, [
    "view",
    "pause",
  ]]]);
  const q = new Queue();
  const claims: Record<string, unknown> = {};
  let calls = 0, nonce = "", challenge = "";
  const provider: WorkspaceProvider = {
    audience: "local",
    directory: () => directory,
    keys: () => [fake.key],
    exchange: async ({ code, redirectUri, verifier, audience }) => {
      calls++;
      const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier),
      );
      check(
        new Uint8Array(hash).toBase64({
          alphabet: "base64url",
          omitPadding: true,
        }) === challenge,
      );
      check(
        redirectUri === origin + "/auth/callback" && code === "synthetic" &&
          audience === "local",
      );
      const t = Math.floor(Date.now() / 1000);
      return fake.sign({
        iss: "https://accounts.google.com",
        sub: subject,
        hd: "floorp.app",
        aud: audience,
        nonce,
        email_verified: true,
        iat: t - 2,
        exp: t + 200,
        ...claims,
      });
    },
  };
  const build = (timeoutMs = 2000) =>
    workspaceDashboard({
      origin,
      queue: q,
      worker: new Worker(q, new MockGVisor()),
      provider,
      timeoutMs,
      loginSeconds: 300,
      sessionSeconds: 900,
    });
  const serve = build();
  const start = async (handler = serve, prior?: string) => {
    const res = await handler(
      new Request(origin + "/auth/login", {
        method: "POST",
        headers: { Origin: origin, ...(prior ? { Cookie: prior } : {}) },
      }),
    );
    check(
      res.status === 303 && res.headers.get("Cache-Control") === "no-store",
    );
    const url = new URL(res.headers.get("Location")!);
    check(
      url.origin === "https://accounts.google.com" &&
        url.searchParams.get("hd") === "floorp.app" &&
        url.searchParams.get("response_type") === "code" &&
        url.searchParams.get("code_challenge_method") === "S256",
    );
    nonce = url.searchParams.get("nonce")!;
    challenge = url.searchParams.get("code_challenge")!;
    check(nonce && challenge);
    const c = res.headers.getSetCookie()[0];
    check(c.includes("Secure; HttpOnly; SameSite=Lax"));
    const path = origin + "/auth/callback?code=synthetic&state=" +
      url.searchParams.get("state");
    const cookie = c.split(";")[0];
    return Object.assign(
      (signal?: AbortSignal) =>
        handler(new Request(path, { headers: { cookie }, signal })),
      { cookie },
    );
  };
  return {
    q,
    serve,
    start,
    build,
    claims,
    directory,
    provider,
    calls: () => calls,
  };
}
Deno.test("合成 Workspace の認証から管理 API 操作、権限更新とログアウトまで", async () => {
  const s = setup();
  try {
    const done = await s.start();
    const results = await Promise.all([done(), done()]);
    check(
      results.map((r) => r.status).sort().join() === "303,403" &&
        s.calls() === 1,
    );
    const success = results.find((r) => r.status === 303)!;
    check(success.headers.get("Location") === "/");
    const active = success.headers.getSetCookie().find((c) =>
      c.startsWith("__Host-steward-session=")
    )!;
    check(
      active.includes("Secure; HttpOnly; SameSite=Lax") &&
        !active.includes(subject),
    );
    check(Number(active.split("Max-Age=")[1]) <= 200);
    const headers = {
      Cookie: active.split(";")[0],
      Origin: origin,
      "Content-Type": "text/plain",
      "X-Steward-Revision": "0",
    };
    const view = () => new Request(origin + "/api", { headers });
    const command = () =>
      new Request(origin + "/api", { method: "POST", headers, body: "/pause" });
    check((await s.serve(view())).status === 200);
    s.directory.set(subject, ["view"]);
    check(
      (await s.serve(command())).status === 403 && s.q.mode() === "running",
    );
    s.directory.set(subject, ["view", "pause"]);
    check((await s.serve(command())).status === 200 && s.q.mode() === "paused");
    check((await s.build()(view())).status === 401);
    check(
      (await s.serve(
        new Request(origin + "/auth/logout", { method: "POST", headers }),
      )).status === 303,
    );
    check((await s.serve(view())).status === 401);
  } finally {
    s.q.close();
  }
});
Deno.test("Workspace 未所属・失効・未登録、途中終了時は閲覧を許可しない", async () => {
  const s = setup();
  try {
    const req = new Request(origin + "/api");
    const initial = await s.serve(req);
    check(
      initial.status === 401 &&
        initial.headers.get("X-Steward-Workspace") === "1",
    );
    for (
      const change of [{ hd: "example.invalid" }, { exp: 1 }, {
        nonce: "different",
      }]
    ) {
      Object.assign(s.claims, change);
      const finish = await s.start();
      check((await finish()).status === 403);
      for (const key of Object.keys(change)) delete s.claims[key];
    }
    s.directory.clear();
    check((await (await s.start())()).status === 403);
    s.provider.exchange = () => new Promise(() => {});
    const finish = await s.start(s.build(25));
    check((await finish()).status === 403);
    check((await finish()).status === 403);
    check((await s.serve(req)).status === 401);
  } finally {
    s.q.close();
  }
});

Deno.test("認証の待機中にログアウト・再ログイン・画面離脱した場合、遅い応答でログインを復活させない", async () => {
  for (const action of ["logout", "restart", "leave"]) {
    const s = setup();
    const release = Promise.withResolvers<void>(),
      started = Promise.withResolvers<void>();
    try {
      const exchange = s.provider.exchange;
      let interrupted = false;
      s.provider.exchange = async (input, signal) => {
        const result = await exchange(input, signal);
        signal.addEventListener("abort", () => interrupted = true, {
          once: true,
        });
        started.resolve();
        await release.promise;
        return result;
      };
      const finish = await s.start(), client = new AbortController();
      const first = finish(client.signal);
      await started.promise;
      let next;
      if (action === "leave") client.abort();
      if (action === "restart") next = await s.start(s.serve, finish.cookie);
      if (action === "logout") {
        const logout = await s.serve(
          new Request(origin + "/auth/logout", {
            method: "POST",
            headers: { Origin: origin, Cookie: finish.cookie },
          }),
        );
        check(logout.status === 303);
      }
      release.resolve();
      const late = await first;
      check(
        late.status === 403 && interrupted &&
          late.headers.getSetCookie().length === 0,
      );
      check((await (next ?? await s.start())()).status === 303);
    } finally {
      release.resolve();
      s.q.close();
    }
  }
});

Deno.test("認証できない場合は管理画面に戻れる案内だけを表示し、復旧後にやり直せる", async () => {
  const s = setup();
  try {
    const exchange = s.provider.exchange;
    for (const status of [403, 503]) {
      if (status === 403) s.directory.clear();
      else {s.provider.exchange = () =>
          Promise.reject(Error("synthetic-provider-detail"));}
      const res = await (await s.start())();
      check(
        res.status === status &&
          res.headers.get("Cache-Control") === "no-store" &&
          res.headers.get("Referrer-Policy") === "no-referrer",
      );
      check(res.headers.get("Content-Type")?.startsWith("text/html"));
      const body = await res.text();
      check(
        body.includes('href="/"') && body.includes("管理画面") &&
          !body.includes("synthetic") && !body.includes("/auth/callback"),
      );
      s.directory.set(subject, ["view"]);
      s.provider.exchange = exchange;
    }
    check((await (await s.start())()).status === 303);
  } finally {
    s.q.close();
  }
});

Deno.test("権限台帳の一時停止は復旧可能、配属解除後は再登録しても再ログインまで閲覧できない", async () => {
  const s = setup();
  try {
    const res = await (await s.start())();
    const active = res.headers.getSetCookie().find((c) =>
      c.startsWith("__Host-steward-session=")
    )!;
    const view = () =>
      s.serve(
        new Request(origin + "/api", {
          headers: { Cookie: active.split(";")[0] },
        }),
      );
    const directory = s.provider.directory;
    s.provider.directory = () => {
      throw Error("synthetic directory unavailable");
    };
    const failure = await view();
    check(
      failure.status === 503 && await failure.text() === "" &&
        failure.headers.get("X-Steward-Workspace") === "1",
    );
    s.provider.directory = directory;
    check((await view()).status === 200);
    s.directory.delete(subject);
    check((await view()).status === 401);
    s.directory.set(subject, ["view"]);
    check((await view()).status === 401);
    check((await (await s.start())()).status === 303);
  } finally {
    s.q.close();
  }
});

Deno.test("本人確認の途中でも権限台帳を再確認し、別タブからのログアウトで待機を解除", async () => {
  for (const action of ["directory", "logout"]) {
    const s = setup(),
      entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    try {
      let stopped = false;
      s.provider.keys = async (signal) => {
        signal.addEventListener("abort", () => stopped = true, { once: true });
        entered.resolve();
        await release.promise;
        return [fake.key];
      };
      const finish = await s.start();
      const waiting = finish();
      await entered.promise;
      if (action === "logout") {
        await s.serve(
          new Request(origin + "/auth/logout", {
            method: "POST",
            headers: { Origin: origin, Cookie: finish.cookie },
          }),
        );
      } else {
        s.directory.set(subject, ["pause"]);
        release.resolve();
      }
      const denied = await waiting;
      check(denied.status === 403 && !denied.headers.has("Set-Cookie"));
      check(stopped === (action === "logout"));
      release.resolve();
      s.directory.set(subject, ["view"]);
      check((await finish()).status === 403);
      check((await (await s.start())()).status === 303);
    } finally {
      release.resolve();
      s.q.close();
    }
  }
});
