import { actionPages } from "./github_action_pages.ts";
import { REPO } from "./queue.ts";

const path = "/actions/runs/4/artifacts?per_page=100";
const base = "https://api.github.com/repos/" + REPO + path;
function check(ok: unknown) {
  if (!ok) throw Error("unexpected listing");
}
Deno.test("Actions 中間ページの前後関係を検証し、全10ページを固定の取得先だけで照合する", async () => {
  for (
    const fault of [
      "none",
      "missing-prev",
      "duplicate",
      "repository",
      "filter",
      "wrong-last",
      "cap",
    ]
  ) {
    let calls = 0;
    let invalidRequest = false;
    const pages = actionPages(
      (request) => {
        const n = calls++ % 10 + 1;
        if (
          request.url !== base + (n === 1 ? "" : "&page=" + n)
        ) invalidRequest = true;
        const links = [];
        const rel = (page: number, name: string) =>
          "<https://api.github.com/repositories/7/actions/runs/4/artifacts?page=" +
          page + '&per_page=100>; rel="' + name + '"';
        if (n > 1 && !(fault === "missing-prev" && n === 4)) {
          links.push(rel(n - 1, "prev"));
        }
        if (n < 10) links.push(rel(n + 1, "next"), rel(10, "last"));
        if (n === 4) {
          if (fault === "duplicate") links.push(rel(5, "next"));
          if (fault === "repository") links[0] = links[0].replace("/7/", "/8/");
          if (fault === "filter") links[0] = links[0].replace("100", "50");
          if (fault === "wrong-last") links[2] = rel(9, "last");
        }
        return Promise.resolve(
          Response.json({
            total_count: 1000,
            artifacts: Array.from(
              { length: 100 },
              (_, i) => ({ id: (n - 1) * 100 + i + 1 }),
            ),
          }, { headers: { link: links.join(", ") } }),
        );
      },
      path,
      7,
      "artifacts",
      fault === "cap" ? 9 : 10,
      new AbortController().signal,
    );
    const items = await pages.catch(() => null);
    check(!invalidRequest);
    if (fault === "none") {
      check(
        calls === 20 && items?.length === 1000 &&
          items.every((item, i) => item.id === i + 1),
      );
    } else check(!items && calls === (fault === "cap" ? 1 : 4));
  }
});
