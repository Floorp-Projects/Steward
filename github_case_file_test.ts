import { githubCaseFiles } from "./github_case_file.ts";
import { REPO } from "./queue.ts";
const ref = {
  repo: REPO,
  sha: "1".repeat(40),
  path: "_qa/タブ #1.yaml",
  issue: 8,
  pr: 9,
};
const name = ref.path.slice(4);
const body = {
  type: "file",
  name,
  path: ref.path,
  encoding: "base64",
  content: "YWJj\n",
  size: 3,
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected file result");
}
Deno.test("QA ファイルは対象コミットと固定のリポジトリだけを読み、応答中の別 URL は使用しない", async () => {
  const stop = new AbortController();
  let calls = 0;
  const read = githubCaseFiles((req) => {
    calls++;
    check(
      req.method === "GET" && req.redirect === "error" &&
        req.url ===
          "https://api.github.com/repos/" + REPO + "/contents/_qa/" +
            encodeURIComponent(name) + "?ref=" + ref.sha,
    );
    return Promise.resolve(
      Response.json({
        ...body,
        download_url: "https://example.invalid/not-used",
      }),
    );
  });
  const result = await read(ref, stop.signal);
  check(result?.bytes.toHex() === "616263" && result.path === ref.path);
  for (
    const bad of [{ repo: "other" }, { sha: "main" }, {
      path: "_qa/dir/other.yaml",
    }, { path: "_qa/other.json" }]
  ) {
    check(await read({ ...ref, ...bad }, stop.signal) === null);
  }
  stop.abort();
  check(await read(ref, stop.signal) === null);
  check(calls === 1);
});
Deno.test("正式QAの取得中断をヘッダー受信後の本文読み取りにも伝える", async () => {
  const stop = new AbortController(), reading = Promise.withResolvers<void>();
  let cancelled = false;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const read = githubCaseFiles(() =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            stream = c;
          },
          pull() {
            reading.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }, { highWaterMark: 0 }),
        { headers: { "Content-Type": "application/json" } },
      ),
    )
  );
  const pending = read(ref, stop.signal);
  await reading.promise;
  stop.abort();
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!cancelled) stream.close();
  check(await pending === null);
  check(cancelled);
});

Deno.test("QA 原本の形式、ファイル名、長さ、取得中断を照合して不完全な入力を返さない", async () => {
  for (
    const change of [
      { path: "other" },
      { name: "other" },
      { size: 4 },
      { encoding: "none" },
      { type: "dir" },
      { content: "YWJj?" },
      { target: "link" },
      { submodule_git_url: "other" },
      { abort: true },
    ]
  ) {
    const stop = new AbortController();
    const read = githubCaseFiles(() => {
      if ("abort" in change) stop.abort();
      return Promise.resolve(Response.json({ ...body, ...change }));
    });
    check(await read(ref, stop.signal) === null);
  }
});
