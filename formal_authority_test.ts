import {
  formalAuthority,
  formalDecisions,
  mergeAuthority,
} from "./formal_authority.ts";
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
Deno.test("検証とレビューで承認、保留、指摘を区別し、別用途・不正な形式・期限切れを拒否", async () => {
  const item = { caseIndex: 0, outcome: "passed" };
  const common = {
    actor: "worker",
    id: "d1",
    context: "sha256:" + "a".repeat(64),
  };
  const verify = { ...common, criteria: [item], regression: item };
  const review = { ...common, verdict: "approved", unresolvedMajor: 0 };
  let value: unknown = verify, change = {}, path = "";
  const client = formalDecisions({
    ...config,
    request: (req) => {
      path = new URL(req.url).pathname;
      return Promise.resolve(response(req, value, change));
    },
  });
  check((await client.verification(42, signal))?.criteria[0].caseIndex === 0);
  check(path === "/v1/qa/42/verification");
  check(!await client.review(42, signal));
  check(String(path) === "/v1/qa/42/review");
  for (
    value of [
      { ...verify, criteria: [] },
      { ...verify, criteria: [{ ...item, caseIndex: -1 }] },
      { ...verify, criteria: [null] },
      { ...verify, regression: { ...item, outcome: true } },
      { ...verify, context: "other" },
      review,
    ]
  ) check(!await client.verification(42, signal));
  for (
    value of [
      { ...review, id: "" },
      { ...review, actor: null },
      { ...review, verdict: "ok" },
      { ...review, unresolvedMajor: -1 },
      { ...review, unresolvedMajor: 0.1 },
      { ...review, extra: true },
    ]
  ) check(!await client.review(42, signal));
  for (const verdict of ["pending", "changes_requested", "approved"]) {
    value = { ...review, verdict };
    const result = await client.review(42, signal);
    check(
      result?.verdict === verdict && result.validUntil &&
        result.validUntil > Date.now() &&
        result.authorityDigest?.startsWith("sha256:"),
    );
  }
  change = { expires: 1 };
  check(!await client.review(42, signal));
  value = verify;
  check(!await client.verification(42, signal));
});
Deno.test("マージ時点の権限は案件・PR・本人・時刻・変更・ブランチすべてを照合し外部に本人情報を渡さない", async () => {
  const subject = { issue: 42, pr: 7, sha: pull.sha, branch: "stable", signal };
  const value = {
    userId: 123456,
    mergedAt: "2026-01-01T12:00:00Z",
    commit: "d".repeat(40),
    pr: 7,
    sha: pull.sha,
    branch: "stable",
    allowed: true,
    reference: "audit-71",
  };
  let change = {};
  const confirm = mergeAuthority({
    ...config,
    request: (req) => {
      check(
        req.url === config.origin + "/v1/qa/42/merge" && req.method === "GET" &&
          !req.body && !JSON.stringify([...req.headers]).includes(value.commit),
      );
      return Promise.resolve(response(req, { ...value, ...change }));
    },
  });
  const read = () =>
    confirm(value.userId, value.mergedAt, value.commit, subject);
  const proof = await read();
  check(
    proof && typeof proof !== "string" && proof.reference === "audit-71" &&
      proof.validUntil > Date.now(),
  );
  for (
    change of [
      { pr: 8 },
      { userId: 9 },
      { mergedAt: "2026-02-01T12:00:00Z" },
      { commit: pull.sha },
      { sha: value.commit },
      { branch: "other" },
      { allowed: false },
      { allowed: "true" },
      { reference: "" },
      { extra: "hidden" },
    ]
  ) check(await read() === null);
  const recent = new Date(Date.now() - 1000).toISOString().replace(
    /\.\d{3}Z$/,
    "Z",
  );
  const early = mergeAuthority({
    ...config,
    request: (req) =>
      Promise.resolve(
        response(req, { ...value, mergedAt: recent }, {
          observed: Date.parse(recent) - 1,
        }),
      ),
  });
  check(await early(value.userId, recent, value.commit, subject) === null);
});
