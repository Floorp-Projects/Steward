import { githubArtifacts } from "./github_artifacts.ts";
import type { ExecutionRef, FormalInputs } from "./formal_sources.ts";
import { Queue, REPO } from "./queue.ts";
const ref: ExecutionRef = {
  repo: REPO,
  issue: 2,
  pr: 3,
  sha: "a".repeat(40),
  workflow: "qa",
  authority: "approved",
  check: null,
  revision: "r1",
  runId: 4,
  attempt: 2,
};
const binding = { ...ref, repositoryId: 5, headRepositoryId: 6, workflowId: 7 };
const digest = "sha256:" + "e".repeat(64);
const entry = {
  id: 11,
  version: "fixture",
  build: "1",
  digest,
  cases: [{ os: "windows" as const, name: "one" }],
};
const origin = {
  id: 4,
  head_sha: ref.sha,
  repository_id: 5,
  head_repository_id: 6,
};
const item = {
  id: 11,
  workflow_run: origin,
  digest,
  expired: false,
  size_in_bytes: 3,
};
const signal = new AbortController().signal;
function check(condition: unknown): asserts condition {
  if (!condition) throw Error("Unexpected catalog");
}
function reader(
  queue: Queue,
  request: () => Promise<Response>,
  approved: FormalInputs["index"] = () =>
    Promise.resolve({ ...ref, entries: [entry] }),
  directory = ".test",
) {
  return githubArtifacts({
    queue,
    request,
    approved,
    bindings: [binding],
    directory,
    maxBytes: 5,
  });
}
function response(...artifacts: unknown[]) {
  return Response.json({ total_count: artifacts.length, artifacts });
}

Deno.test("試行を区別しない一覧でも同じ成果物 ID を別試行に再登録しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    let id = 11;
    const read = (attempt: number) =>
      githubArtifacts({
        queue: q,
        request: () => Promise.resolve(response({ ...item, id })),
        approved: (run) =>
          Promise.resolve({ ...run, entries: [{ ...entry, id }] }),
        bindings: [binding],
        directory: ".test",
        maxBytes: 5,
      }).index({ ...ref, attempt }, signal);
    check(await read(2));
    q.close();
    q = new Queue(path);
    check(!await read(3));
    const peer = new Queue(path);
    try {
      // A conflict at the end must not reserve the preceding new ID.
      const batch = new Map([[12, { digest, size: 3 }], [11, {
        digest,
        size: 3,
      }]]);
      check(!peer.bindArtifactOrigins(binding, { ...ref, attempt: 4 }, batch));
      check(
        !peer.bindArtifactOrigins(
          binding,
          ref,
          new Map([[11, { digest, size: 4 }]]),
        ),
      );
      check(
        !peer.bindArtifactOrigins(
          binding,
          ref,
          new Map([[11, { digest: "sha256:" + "f".repeat(64), size: 3 }]]),
        ),
      );
    } finally {
      peer.close();
    }
    check(await read(2));
    id = 12;
    check(await read(3));
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("成果物の出所・対象・期限・ダイジェストと一覧の完全性を独立に照合", async () => {
  const q = new Queue();
  try {
    for (
      const patch of [
        { id: 12 },
        { expired: true },
        { expired: null },
        { size_in_bytes: 0 },
        { size_in_bytes: 6 },
        { size_in_bytes: 1.5 },
        { digest: null },
        { digest: "sha256:" + "a".repeat(64) },
        ...[
          { id: 8 },
          { head_sha: "b".repeat(40) },
          { repository_id: 6 },
          { head_repository_id: 5 },
          { run_attempt: 1 },
          { workflow_id: 8 },
        ].map((change) => ({ workflow_run: { ...origin, ...change } })),
      ]
    ) {
      const source = reader(
        q,
        () => Promise.resolve(response({ ...item, ...patch })),
      );
      check(await source.index(ref, signal) === null);
    }
    for (
      const invalid of [
        response(item, item),
        Response.json({ total_count: 2, artifacts: [item] }),
        Response.json({ total_count: 1, artifacts: [item] }, {
          headers: { link: '<https://example.invalid/>; rel="next"' },
        }),
      ]
    ) {
      check(
        await reader(q, () => Promise.resolve(invalid)).index(ref, signal) ===
          null,
      );
    }
    let calls = 0;
    const source = reader(q, () => {
      calls++;
      return Promise.resolve(response(item));
    }, () => Promise.resolve({ ...ref, attempt: 1, entries: [entry] }));
    check(!await source.index(ref, signal));
    check(!await source.index({ ...ref, pr: 8 }, signal));
    check(!await source.index(ref, AbortSignal.abort()));
    check(calls === 0);
  } finally {
    q.close();
  }
});

Deno.test("複数原本の合計上限と、同じ実行番号の別試行に属する未承認ファイルを区別", async () => {
  const q = new Queue();
  try {
    const second = {
      ...entry,
      id: 12,
      cases: [{ os: "linux" as const, name: "one" }],
    };
    let size = 3;
    const read = reader(q, () =>
      Promise.resolve(
        response(item, { ...item, id: 12, size_in_bytes: size }, {
          ...item,
          id: 13,
          expired: true,
        }),
      ), () => Promise.resolve({ ...ref, entries: [entry, second] }));
    check(!await read.index(ref, signal));
    size = 2;
    check((await read.index(ref, signal))?.entries.length === 2);
    check(!await read.original(ref, 13, signal));
  } finally {
    q.close();
  }
});

Deno.test("後続の目録照合が失効を検出した後で古い応答を受けても原本の読み取りを再許可しない", async () => {
  const q = new Queue();
  try {
    Deno.mkdirSync(".test", { recursive: true });
    const dir = Deno.makeTempDirSync({ dir: ".test" });
    const path = dir + "/11.zip";
    try {
      Deno.writeTextFileSync(path, "abc");
      const pending = Promise.withResolvers<Response>(),
        started = Promise.withResolvers<void>();
      let calls = 0;
      const source = reader(
        q,
        () => {
          if (++calls === 2) {
            started.resolve();
            return pending.promise;
          }
          return Promise.resolve(response({ ...item, expired: calls === 3 }));
        },
        undefined,
        dir,
      );
      check(await source.index(ref, signal));
      check((await source.original(ref, 11, signal))?.bytes.length === 3);
      check(!await source.original({ ...ref, attempt: 3 }, 11, signal));
      Deno.writeTextFileSync(path, "abcd");
      check(!await source.original(ref, 11, signal));
      Deno.writeTextFileSync(path, "abc");
      const old = source.index(ref, signal);
      await started.promise;
      check(!await source.index(ref, signal));
      pending.resolve(response(item));
      const late = await old;
      check(!await source.original(ref, 11, signal));
      check(!late);
    } finally {
      Deno.removeSync(path);
      Deno.removeSync(dir);
    }
  } finally {
    q.close();
  }
});
Deno.test("複数ページの末尾の承認済み原本は2回の一覧が完全一致した場合だけ採用", async () => {
  const base = "https://api.github.com/repos/" + REPO +
    "/actions/runs/4/artifacts?per_page=100";
  for (
    const fault of [
      "none",
      "default",
      "repeated",
      "moved",
      "changed",
      "count",
      "missing",
      "wrong",
      "limit",
      "aborted",
    ]
  ) {
    const queue = new Queue(), stop = new AbortController();
    try {
      let calls = 0;
      const source = githubArtifacts({
        queue,
        directory: ".test",
        bindings: [binding],
        maxBytes: 5,
        maxPages: fault === "default" ? undefined : 2,
        approved: () => Promise.resolve({ ...ref, entries: [entry] }),
        request: (req) => {
          const second = calls % 2 === 1;
          check(
            req.url === base + (second ? "&page=2" : "") &&
              req.method === "GET" && req.redirect === "error",
          );
          calls++;
          if (fault === "aborted" && calls === 2) stop.abort();
          const list = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i }));
          if (fault === "repeated") list[0] = { id: 11 };
          if (fault === "moved" && calls === 3) list.reverse();
          const link = second
            ? "<" + base + '&page=1>; rel="prev"'
            : "<" + base + "&page=" + (fault === "wrong" ? 3 : 2) +
              '>; rel="next"';
          return Promise.resolve(Response.json({
            total_count: fault === "limit"
              ? 201
              : fault === "count" && second
              ? 102
              : 101,
            artifacts: second
              ? [
                fault === "changed" && calls === 4
                  ? { ...item, expired: true }
                  : item,
              ]
              : list,
          }, { headers: fault === "missing" ? {} : { link } }));
        },
      });
      const index = await source.index(ref, stop.signal);
      check(!!index === (fault === "none"));
      if (fault === "none") check(calls === 4);
      else {
        check(await source.original(ref, 11, signal) === null);
        check(
          queue.bindArtifactOrigins(
            binding,
            { ...ref, attempt: 3 },
            new Map([[11, { digest, size: 3 }]]),
          ),
        );
      }
      if (["default", "missing", "wrong", "limit"].includes(fault)) {
        check(calls === 1);
      }
      if (fault === "aborted") check(calls === 2);
    } finally {
      queue.close();
    }
  }
});
