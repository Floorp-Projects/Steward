import { formalAuthority } from "./formal_authority.ts";
import { REPO } from "./queue.ts";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected formal authority result");
}
const config = {
  authority: "fixture",
  origin: "https://qa.example.invalid",
  timeoutMs: 1000,
  maxAgeMs: 5000,
};
const signal = new AbortController().signal;
const pull = { pr: 7, sha: "a".repeat(40), complete: true, status: "clear" };
const actors = {
  revision: "team-1",
  bindings: [{ role: "review", handle: "worker-1", actor: "actor-7" }],
};
function response(req: Request, value: unknown, change: object = {}) {
  const observed = Date.now() - 100;
  return Response.json({
    authority: config.authority,
    repo: REPO,
    issue: 42,
    nonce: req.headers.get("X-Steward-Nonce"),
    observed,
    expires: observed + 10000,
    value,
    ...change,
  });
}
Deno.test("QA の照会は指定した案件と確認元だけを読み、使い回した応答と不完全な回答を拒否", async () => {
  const requests: Request[] = [];
  let change = {}, value: unknown = actors;
  const client = formalAuthority({
    ...config,
    request: (req) => {
      requests.push(req);
      return Promise.resolve(response(req, value, change));
    },
  });
  const directory = await client.actors(42, signal);
  check(
    directory?.bindings[0].actor === "actor-7" &&
      directory.expiresAt <= Date.now() + config.maxAgeMs,
  );
  value = pull;
  check((await client.pullState(42, signal))?.status === "clear");
  check(
    requests.map((r) => r.url).join() ===
      [config.origin + "/v1/qa/42/actors", config.origin + "/v1/qa/42/pull"]
        .join(),
  );
  for (const req of requests) {
    check(
      req.method === "GET" && !req.body && req.credentials === "omit" &&
        req.cache === "no-store" && req.redirect === "error",
    );
  }
  const nonce = requests[0].headers.get("X-Steward-Nonce");
  check(nonce && nonce !== requests[1].headers.get("X-Steward-Nonce"));
  for (
    change of [
      { nonce },
      { issue: 2 },
      { repo: "other" },
      { authority: "other" },
      { observed: Date.now() + 60000 },
      { expires: 1 },
      { observed: 1 },
      { extra: "fixture" },
    ]
  ) {
    check(!await client.pullState(42, signal));
  }
  change = {};
  for (
    value of [
      { ...pull, complete: false },
      { ...pull, status: "changes-requested" },
      { ...pull, sha: "abc" },
      { ...pull, eventId: 9 },
      { ...pull, pr: 0 },
      { ...pull, status: "closed" },
    ]
  ) check(!await client.pullState(42, signal));
  value = { ...pull, status: "conflict", eventId: 33 };
  check((await client.pullState(42, signal))?.status === "conflict");
  for (
    value of [
      { ...actors, bindings: [...actors.bindings, ...actors.bindings] },
      { ...actors, bindings: [{ ...actors.bindings[0], extra: "fixture" }] },
      { ...actors, revision: "" },
    ]
  ) check(!await client.actors(42, signal));
  const count = requests.length;
  check(
    !await client.actors(-1, signal) &&
      !await client.pullState(42, AbortSignal.abort()) &&
      count === requests.length,
  );
});
