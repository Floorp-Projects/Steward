import { Queue, REPO } from "../queue.ts";
import { monitorServices } from "../service_monitor.ts";

export const pageLost = 75;
export async function exerciseSweep(path: string, crash: boolean) {
  const q = new Queue(path), pages: number[] = [];
  const stop = new AbortController();
  const watchdog = setTimeout(() => stop.abort(), 4000);
  try {
    if (crash) {
      const save = q.progress.advance.bind(q.progress);
      q.progress.advance = (from, next) => {
        if (
          from.position === 2 && next === 3 && q.github.list().length === 40
        ) {
          // The second page is committed, but the cursor still points to it.
          Deno.exit(pageLost);
        }
        return save(from, next);
      };
    } else if (
      q.observations.report()?.find((r) => r.key === "backlog")?.phase !==
        "unfinished" ||
      q.progress.read("backlog")?.position !== 2 ||
      q.github.list().length !== 40
    ) {
      throw Error("Unexpected pre-recovery position");
    }
    const states: string[] = [];
    await monitorServices(
      q,
      {
        backlog: {
          intervalMs: 1,
          config: {
            request(url) {
              const page = Number(
                new URL(String(url)).searchParams.get("page"),
              );
              pages.push(page);
              return Promise.resolve(
                Response.json(
                  Array.from({ length: page === 3 ? 1 : 20 }, (_, i) => ({
                    number: 20 * (page - 1) + i + 1,
                    state: "open",
                    updated_at: "2026-01-01T00:00:00Z",
                    repository_url: "https://api.github.com/repos/" + REPO,
                    assignees: [],
                    user: { type: "User" },
                  })),
                ),
              );
            },
          },
        },
      },
      stop.signal,
      ({ state }) => {
        states.push(state);
        if (states.length === 3) stop.abort();
      },
    );
    if (
      crash || q.observations.report()?.find((r) =>
          r.key === "backlog"
        )?.phase !== "stopped" ||
      pages.join() !== "2,3,1" ||
      states.join() !== "idle,processed,idle" ||
      q.github.list().length !== 41 || q.github.list().some((r) =>
        r.revision !== 1
      ) || q.outbox.pending().length
    ) {
      throw Error("Backlog page replay mismatch");
    }
  } finally {
    clearTimeout(watchdog);
    q.close();
  }
}
