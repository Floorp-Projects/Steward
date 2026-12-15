import { parseUniqueJson } from "./unique_json.ts";
import { readGithubJson } from "./github_http.ts";
import { readOpenIssues } from "./github_reader.ts";
import { REPO } from "./queue.ts";

function check(ok: unknown) {
  if (!ok) throw Error("Unexpected JSON result");
}

Deno.test("JSON内の引用符や区切り文字、別オブジェクトの同名項目を保持する", () => {
  const text =
    '{"lines":[{"body":"報告: \\"a\\":\\\\終了"},{"body":"https://example.invalid:443/"}],"empty":{},"stamp":"10:00:05"}';
  const bytes = new TextEncoder().encode(text);
  check(JSON.stringify(parseUniqueJson(bytes)) === text);
  for (
    const value of [
      '{"a":1,"\\u0061":1}',
      '[{"nested":{"":1,"":null}}]',
      '{"x":1,"x":2}',
    ]
  ) {
    let failed = false;
    try {
      parseUniqueJson(new TextEncoder().encode(value));
    } catch {
      failed = true;
    }
    check(failed);
  }
});

Deno.test("GitHubの一覧と個別取得の両方で重複した状態を採用しない", async () => {
  const item = JSON.stringify({
    number: 12,
    state: "open",
    updated_at: "2026-01-01T00:00:00Z",
    assignees: [],
    repository_url: "https://api.github.com/repos/" + REPO,
  }).replace('"state":', '"state":"closed","state":');
  const response = () =>
    Promise.resolve(
      new Response("[" + item + "]", {
        headers: { "content-type": "application/json" },
      }),
    );
  const signal = new AbortController().signal;
  for (
    const read of [
      () => readOpenIssues(1, signal, response),
      () => readGithubJson(response, "/issues", signal),
    ]
  ) {
    let failed = false;
    try {
      await read();
    } catch {
      failed = true;
    }
    check(failed);
  }
});
