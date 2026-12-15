import { initializeReceiver } from "./receiver_store.ts";
import { dashboardAsset, openDashboard } from "./dashboard_server.ts";
import { opened } from "./demo.ts";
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
function setup(q = new Queue()) {
  const directory = new Map<string, Principal["grants"]>([[subject, [
    "view",
    "pause",
  ]]]);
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
Deno.test("管理画面専用のプロセスは停止の受理と終了確認を分け、再起動と再ログイン後も同じ操作を照合する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const owner = new Queue(path),
    host = new MockGVisor(),
    worker = new Worker(owner, host);
  let admin: ReturnType<typeof openDashboard> | undefined;
  try {
    initializeReceiver(path, 17, true);
    const s = setup(owner);
    s.directory.set(subject, ["view", "emergency", "resume"]);
    const server = () =>
      openDashboard(path, 17, {
        origin,
        provider: s.provider,
        loginSeconds: 60,
        sessionSeconds: 120,
        timeoutMs: 2000,
      });
    admin = server();
    let serve = admin.handler;
    const login = async () => {
      const res = await (await s.start(serve))();
      check(res.status === 303);
      return res.headers.getSetCookie().find((c) =>
        c.startsWith("__Host-steward-session=")
      )!.split(";")[0];
    };
    const id = crypto.randomUUID();
    let cookie = await login();
    const call = (body?: string, rev?: number, command = id) =>
      serve(
        new Request(origin + "/api", {
          method: body ? "POST" : "GET",
          body,
          headers: {
            cookie,
            origin,
            "Content-Type": "text/plain",
            "X-Steward-Command": command,
            ...rev === undefined ? {} : { "X-Steward-Revision": String(rev) },
          },
        }),
      );
    owner.receive(opened(1));
    owner.receive(opened(2));
    const job = worker.start()!;
    const response = await call("/emergency");
    check(response.status === 200);
    const state = await response.json();
    check(
      state.mode === "emergency" && state.occupied && !state.demo &&
        host.active?.id === "1/1",
    );
    check(
      (await call("/resume", state.modeRevision, crypto.randomUUID()))
        .status === 409,
    );
    await admin.close();
    check((await call()).status === 503);
    admin = server();
    serve = admin.handler;
    check((await call()).status === 401);
    cookie = await login();
    const current = await (await call()).json();
    check(
      current.commandResult?.allowed && current.occupied &&
        current.mode === "emergency",
    );
    host.confirm = false;
    check(!worker.recover("1/1") && owner.occupied());
    host.confirm = true;
    check(
      worker.recover("1/1") && owner.get(job.issue)?.hold === "interrupted",
    );
    check(
      (await call("/resume", current.modeRevision, crypto.randomUUID()))
        .status === 200,
    );
    check(worker.start()?.issue === 2);
    check((await call("/emergency")).status === 200);
    check(owner.mode() === "running" && owner.workingJob()?.issue === 2);
    check((await serve(new Request("https://wrong.invalid/"))).status === 403);
  } finally {
    await admin?.close();
    owner.close();
    Deno.removeSync(path);
  }
});
Deno.test("管理画面の配布は HTML とビルド済み JS・CSS に限定し API と分離する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const root = Deno.makeTempDirSync({ dir: ".test" });
  const asset = (path: string, method = "GET") =>
    dashboardAsset(new Request(origin + path, { method }), root);
  try {
    Deno.mkdirSync(root + "/assets");
    for (
      const [path, type] of [["/index.html", "text/html"], [
        "/assets/chunk-1.js",
        "text/javascript",
      ], ["/assets/app_3.css", "text/css"]]
    ) {
      Deno.writeTextFileSync(root + path, "合成");
      const res = await asset(path);
      check(
        res.status === 200 &&
          res.headers.get("Content-Type")?.startsWith(type) &&
          await res.text() === "合成",
      );
      const head = await asset(path, "HEAD");
      check(
        head.status === 200 && head.headers.get("Content-Length") === "6" &&
          await head.text() === "",
      );
    }
    const shell = await asset("/");
    check(
      shell.status === 200 &&
        shell.headers.get("Referrer-Policy") === "same-origin",
    );
    check((await asset("/", "POST")).status === 405);
    check((await asset("/?test")).status === 400);
    for (
      const path of [
        "/api",
        "/auth/login",
        "/assets/missing.js",
        "/assets/app.js.map",
        "/assets/file.ts",
        "/main.tsx",
      ]
    ) check((await asset(path)).status === 404);
  } finally {
    for (
      const path of [
        "/index.html",
        "/assets/chunk-1.js",
        "/assets/app_3.css",
        "/assets",
        "",
      ]
    ) Deno.removeSync(root + path);
  }
});
Deno.test("登録先の不一致を拒否し、終了時は受理中の操作を完了して新規処理を止める", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const owner = new Queue(path);
  const s = setup(owner);
  const open = (id: number) =>
    openDashboard(path, id, {
      origin,
      provider: s.provider,
      loginSeconds: 60,
      sessionSeconds: 120,
      timeoutMs: 2000,
    });
  let admin: ReturnType<typeof openDashboard> | undefined;
  try {
    for (const registered of [false, true]) {
      if (registered) initializeReceiver(path, 17, true);
      let refused = false;
      try {
        admin = open(18);
      } catch {
        refused = true;
      }
      check(refused && !s.calls());
    }
    admin = open(17);
    const res = await (await s.start(admin.handler))();
    const cookie = res.headers.getSetCookie().find((c) =>
      c.startsWith("__Host-steward-session=")
    )!.split(";")[0];
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        writer = c;
      },
    });
    const pending = admin.handler(
      new Request(origin + "/api", {
        method: "POST",
        body,
        headers: {
          cookie,
          origin,
          "Content-Type": "text/plain",
          "X-Steward-Command": crypto.randomUUID(),
          "X-Steward-Revision": String(owner.modeRevision()),
        },
      }),
    );
    const closed = admin.close();
    check(closed === admin.close());
    const refused = await admin.handler(
      new Request(origin + "/api", { headers: { cookie } }),
    );
    check(
      refused.status === 503 &&
        refused.headers.get("Cache-Control") === "no-store" &&
        owner.mode() === "running",
    );
    writer.enqueue(new TextEncoder().encode("/pause"));
    writer.close();
    check((await pending).status === 200);
    await closed;
    check(owner.mode() === "paused");
  } finally {
    await admin?.close();
    owner.close();
    Deno.removeSync(path);
  }
});
