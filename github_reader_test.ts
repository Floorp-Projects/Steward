import { IssueReadError, readIssue } from "./github_reader.ts";

const repo = "https://api.github.com/repos/Floorp-Projects/Floorp";
const item = {
  number: 900001,
  repository_url: repo,
  state: "open",
  updated_at: "2028-02-29T01:02:03Z",
  assignee: null,
  assignees: [],
  user: { type: "User", login: "fixture-only" },
  body: "fixture-only",
  labels: ["fixture-only"],
  id: 1234,
};
function check(ok: boolean) {
  if (!ok) throw Error("Unexpected issue read");
}
const read = (request: typeof fetch, signal = new AbortController().signal) =>
  readIssue(item.number, signal, request);
const reply = (response: Response): typeof fetch => () =>
  Promise.resolve(response);
async function fails(promise: Promise<unknown>, code: string, status?: number) {
  try {
    await promise;
  } catch (error) {
    check(
      error instanceof IssueReadError && error.code === code &&
        error.status === status,
    );
    check(!String(error).includes("fixture-only"));
    return;
  }
  throw Error("Expected rejection");
}

Deno.test("固定の公開 REST へ認証なし GET のみ。状態は5項目に限定", async () => {
  let calls = 0;
  const current = await read((url, init) => {
    calls++;
    check(url === repo + "/issues/900001");
    check(init?.method === "GET" && init.body == null);
    check(
      init?.redirect === "error" && init.credentials === "omit" &&
        init.cache === "no-store",
    );
    const headers = new Headers(init?.headers);
    check(!headers.has("Authorization") && !headers.has("Cookie"));
    check(init?.signal instanceof AbortSignal);
    return Promise.resolve(Response.json(item));
  });
  check(calls === 1);
  check(
    Object.keys(current).sort().join() ===
      "assigned,author,issue,state,updatedAt",
  );
  check(
    !current.assigned && current.author === "User" && current.state === "open",
  );
  check(current.issue === item.number && current.updatedAt === item.updated_at);
  const closed = await read(reply(Response.json({
    ...item,
    state: "closed",
    user: { type: "Bot" },
    assignees: [{ id: 2 }],
  })));
  check(
    closed.assigned && closed.author === "Bot" && closed.state === "closed",
  );
  const other = await read(
    reply(Response.json({ ...item, user: null, assignee: { id: 1 } })),
  );
  check(other.author === "other" && other.assigned);
});

Deno.test("対象違い・PR・不正な状態・更新日時・担当情報を拒否", async () => {
  for (const issue of [0, -1, 1.5, NaN, 2 ** 53]) {
    await fails(
      readIssue(issue, new AbortController().signal, () => {
        throw Error("unexpected call");
      }),
      "invalid_issue",
    );
  }
  for (const patch of [{ number: 1 }, { repository_url: repo + "-other" }]) {
    await fails(read(reply(Response.json({ ...item, ...patch }))), "mismatch");
  }
  await fails(
    read(reply(Response.json({ ...item, pull_request: {} }))),
    "pull_request",
  );
  for (
    const patch of [
      { state: "unknown" },
      { updated_at: "2028-02-30T01:02:03Z" },
      { updated_at: null },
      { assignees: undefined },
      { assignees: [null] },
      { assignee: false },
    ]
  ) {
    await fails(
      read(reply(Response.json({ ...item, ...patch }))),
      "invalid_response",
    );
  }
});

Deno.test("HTTP・転送・通信・JSON のエラーに原文を含めない", async () => {
  for (const status of [403, 404, 429, 503]) {
    await fails(
      read(reply(new Response("fixture-only", { status }))),
      "http",
      status,
    );
  }
  await fails(
    read(reply(Response.redirect("https://example.invalid/"))),
    "redirect",
  );
  await fails(read(() => Promise.reject(Error("fixture-only"))), "network");
  await fails(read(reply(new Response("fixture-only"))), "invalid_response");
  await fails(
    read(
      reply(
        new Response("{fixture-only", {
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
    "invalid_response",
  );
});

Deno.test("Content-Length と分割された実サイズの両方で 1 MiB を制限", async () => {
  const size = 2 ** 20;
  await fails(
    read(
      reply(
        Response.json(item, {
          headers: { "content-length": String(size + 1) },
        }),
      ),
    ),
    "too_large",
  );
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(size));
      c.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await fails(
    read(
      reply(
        new Response(stream, {
          headers: {
            "content-type": "application/json",
            "content-length": "8",
          },
        }),
      ),
    ),
    "too_large",
  );
  check(cancelled);
});

Deno.test("開始前・本文中の中止と無応答のタイムアウト", async () => {
  const c = new AbortController();
  c.abort("fixture-only");
  let calls = 0;
  await fails(
    read(() => {
      calls++;
      throw Error();
    }, c.signal),
    "aborted",
  );
  check(calls === 0);
  const active = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const pending = read(
    reply(
      new Response(body, { headers: { "content-type": "application/json" } }),
    ),
    active.signal,
  );
  await Promise.resolve();
  active.abort();
  await fails(pending, "aborted");
  check(cancelled);
  await fails(
    read(() => new Promise(() => {}), AbortSignal.timeout(10)),
    "timeout",
  );
});
