import {
  bounded,
  type GitHubTransport,
  readGithubPage,
} from "./github_http.ts";
import { REPO } from "./queue.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete Actions listing");
}
export function pageLimit(n = 1) {
  check(Number.isSafeInteger(n) && n >= 1 && n <= 10);
  return n;
}
// Treat links as consistency evidence only. Never pass a returned URL to
// the transport, even if it points at the expected repository.
function links(
  link: string | null,
  path: string,
  repo: number,
  page: number,
  last: number,
) {
  if (last === 1) {
    check(link === null);
    return;
  }
  check(link);
  const relations = new Map([["first", 1], ["last", last], ["prev", page - 1], [
    "next",
    page + 1,
  ]]);
  const seen = new Set<string>();
  for (const entry of link.split(",")) {
    const match = /^<([^<>]+)>;\s*rel="(first|last|prev|next)"$/.exec(
      entry.trim(),
    );
    check(match);
    const [, href, rel] = match;
    const n = relations.get(rel)!;
    check(!seen.has(rel) && n >= 1 && n <= last && n !== page);
    seen.add(rel);
    const url = new URL(href);
    const expected = new URL("https://api.github.com/repos/" + REPO + path);
    const alt = "/repositories/" + repo + path.split("?")[0];
    check(
      url.origin === expected.origin && !url.username && !url.password &&
        !url.hash &&
        (url.pathname === expected.pathname || url.pathname === alt),
    );
    expected.searchParams.set("page", String(n));
    url.searchParams.sort();
    expected.searchParams.sort();
    check(url.search === expected.search);
  }
  check(seen.has("next") === (page < last) && seen.has("prev") === (page > 1));
}

// Read all pages under one time budget. Multi-page reads need a second
// identical pass because page boundaries can move during a run or retry.
export function actionPages(
  request: GitHubTransport,
  path: string,
  repo: number,
  field: "workflow_runs" | "artifacts",
  limit: number,
  signal: AbortSignal,
  observe?: (rows: unknown[], total?: number) => void,
) {
  pageLimit(limit);
  return bounded(async (stop) => {
    const all: Record<string, unknown>[] = [];
    let total = 0, last = 1;
    for (let pass = 0; pass < 2; pass++) {
      const seen = new Set<number>();
      for (let page = 1; page <= last; page++) {
        stop.throwIfAborted();
        const { value, link } = await readGithubPage(
          request,
          path + (page === 1 ? "" : "&page=" + page),
          stop,
        );
        stop.throwIfAborted();
        check(value && typeof value === "object" && !Array.isArray(value));
        const data = value as Record<string, unknown>;
        const count = data.total_count, items = data[field];
        check(Array.isArray(items));
        try {
          check(
            typeof count === "number" && Number.isSafeInteger(count) &&
              count > 0,
          );
          if (!pass && page === 1) {
            total = count;
            last = Math.ceil(total / 100);
          }
          const reportedLast = Math.ceil(count / 100);
          check(
            page <= reportedLast && items.length ===
                (page === reportedLast ? count - (page - 1) * 100 : 100),
          );
          links(link, path, repo, page, reportedLast);
          for (const item of items) {
            check(
              item && typeof item === "object" && !Array.isArray(item) &&
                Number.isSafeInteger(item.id) && item.id > 0 &&
                !seen.has(item.id),
            );
            seen.add(item.id);
          }
        } catch (error) {
          // A malformed page cannot attest a total or a result. Individual
          // identified attempts can still retire a previously observed pass.
          if (items.length <= 100) observe?.(items);
          throw error;
        }
        if (last > 1) observe?.(items, count);
        check(count === total && count <= 100 * limit);
        if (!pass) {
          all.push(...items);
          if (last === 1) return all;
        } else {
          const offset = (page - 1) * 100;
          for (const [i, item] of items.entries()) {
            check(JSON.stringify(item) === JSON.stringify(all[offset + i]));
          }
        }
      }
    }
    return all;
  }, signal);
}
