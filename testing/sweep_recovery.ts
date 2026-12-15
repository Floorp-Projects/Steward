import { initializeReceiver, openReceiver } from "../receiver_store.ts";
import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import { Queue, REPO } from "../queue.ts";
import { monitorServices } from "../service_monitor.ts";

export const revisitLost = 82;
// Issue 21 moves onto page 1 after the original page has been read. Crash
// after its import commits, before saving the independent revisit cursor.
export async function exerciseRevisit(path: string, crash: boolean) {
  const q = new Queue(path), stop = new AbortController();
  const watchdog = setTimeout(() => stop.abort(), 4000);
  const pages: number[] = [];
  try {
    if (crash) {
      const save = q.progress.advance.bind(q.progress);
      q.progress.advance = (from, next) => {
        if (
          from.position === 5 && from.visit === 1 && next === 2 &&
          q.github.get(21)?.revision === 1
        ) Deno.exit(revisitLost);
        return save(from, next);
      };
    } else {
      const persisted = q.progress.read("backlog");
      if (
        persisted?.position !== 5 || persisted.visit !== 1 ||
        q.github.get(21)?.revision !== 1
      ) throw Error("Unexpected interrupted revisit");
    }
    await monitorServices(
      q,
      {
        backlog: {
          intervalMs: 1,
          config: {
            request(input) {
              const page = Number(
                new URL(String(input)).searchParams.get("page"),
              );
              pages.push(page);
              const first = (page - 1) * 20 +
                (crash && pages.length === 1 ? 1 : 2);
              return Promise.resolve(
                Response.json(Array.from({ length: 20 }, (_, i) => ({
                  number: first + i,
                  state: "open",
                  updated_at: "2026-01-01T00:00:00Z",
                  repository_url: "https://api.github.com/repos/" + REPO,
                  user: { type: "User" },
                  assignees: [],
                }))),
              );
            },
          },
        },
      },
      stop.signal,
      () => {
        if (pages.length >= (crash ? 5 : 2)) stop.abort();
      },
    );
    const after = q.progress.read("backlog");
    if (
      crash || pages.join() !== "1,5" || after?.position !== 6 ||
      after.revisit?.after !== 2 ||
      q.github.get(21)?.revision !== 1 || q.github.get(101)?.revision !== 1 ||
      q.outbox.pending().length
    ) throw Error("Incorrect revisit recovery");
  } finally {
    clearTimeout(watchdog);
    q.close();
  }
}

export const tailLost = 81;
// Crash after recording the full last page. A new arrival must not keep
// the restarted monitor from checking the earlier issue that just aged in.
export async function exerciseTail(path: string, crash: boolean) {
  const q = new Queue(path), stop = new AbortController();
  const watchdog = setTimeout(() => stop.abort(), 4000);
  try {
    if (crash) {
      q.receive(opened(11));
      q.receive(opened(12));
    } else {
      const last = q.progress.read("aging");
      if (last?.position !== 12 || last.through !== 12) {
        throw Error("Lost pass boundary");
      }
      q.receive(opened(13));
    }
    const peer = new DatabaseSync(path);
    try {
      peer.prepare(
        "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened' AND issue=?",
      ).run(crash ? 12 : 11);
    } finally {
      peer.close();
    }
    let pages = 0;
    await monitorServices(
      q,
      {
        aging: { intervalMs: 2, config: { limit: 1, thresholdSeconds: 86400 } },
      },
      stop.signal,
      () => {
        pages++;
        if (crash && pages === 2) Deno.exit(tailLost);
        if (!crash) stop.abort();
      },
    );
    const alerts = q.outbox.pending("discord").filter((o) =>
      o.event === "aging"
    ).map((o) => o.issue);
    if (crash || pages !== 1 || alerts.join() !== "12,11") {
      throw Error("Lost or repeated aging notice");
    }
  } finally {
    clearTimeout(watchdog);
    q.close();
  }
}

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
      q.observations.report(Date.now() + 300001)?.find((r) =>
          r.key === "backlog"
        )?.phase !== "prolonged" ||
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

// An operator restarting after a committed proposal must only see a
// reviewable version for the second issue. No network permission is granted.
export async function verifyReviewTargets(path: string) {
  const reviews = JSON.parse(Deno.readTextFileSync(path + "-reviews"));
  for (const issue of [1, 2]) {
    const { success, stdout, stderr } = await new Deno.Command("deno", {
      args: [
        "run",
        "--cached-only",
        "--no-prompt",
        "--deny-net",
        "--allow-read=" + path,
        "--allow-write=" + path,
        "--allow-env=STEWARD_INSTALLATION_ID",
        "review_closed.ts",
        path,
        "target",
        String(issue),
      ],
      clearEnv: true,
      env: { STEWARD_INSTALLATION_ID: "17", DENO_NO_UPDATE_CHECK: "1" },
      stdin: "null",
      signal: AbortSignal.timeout(7000),
    }).output();
    const decode = (bytes: Uint8Array) =>
      new TextDecoder().decode(bytes).trim();
    if (issue === 1) {
      if (
        success || stdout.length ||
        decode(stderr) !== JSON.stringify({ ok: false, error: "unconfirmed" })
      ) throw Error("Proposed issue exposed a fresh review target");
    } else {
      const { repo, record, actor, event, reason, ...target } = reviews[1];
      if (
        !success || stderr.length || record !== 2 || !actor || !event ||
        !reason ||
        decode(stdout) !== JSON.stringify({ ok: true, repo, target })
      ) throw Error("Pending review target changed");
    }
  }
}

export const proposalLost = 77;
// Interrupt just after the proposal and Discord intent commit. The next
// process must revisit the first record without repeating it, then reach #2.
export async function exerciseReassessment(path: string, crash: boolean) {
  if (crash) initializeReceiver(path, 17);
  const q = openReceiver(path, 17);
  const stop = new AbortController(),
    timer = setTimeout(() => stop.abort(), 4000);
  try {
    const updatedAt = "2026-12-10T12:00:02Z";
    const proposals = () =>
      q.outbox.pending("discord").filter((op) =>
        op.event === "reopen-proposed"
      );
    if (crash) {
      for (const issue of [1, 2]) {
        const opening = {
          issue,
          action: "opened",
          delivery: "a" + issue,
          state: "open",
          assigned: false,
          updatedAt: "2026-12-10T12:00:00Z",
        } as const;
        const closed = {
          ...opening,
          delivery: "b" + issue,
          action: "closed",
          state: "closed",
          updatedAt,
        } as const;
        q.github.observe(opening);
        q.github.observe(closed);
        if (
          q.github.confirm(issue, q.github.get(issue)!.revision, "normal", {
            ...closed,
            author: "User",
          }) !== "closed"
        ) throw Error("Expected human closure");
      }
      q.progress.advance = (from, next) => {
        if (
          from.service === "reassessments" && from.position === 0 &&
          next === 1 && proposals().length === 1
        ) Deno.exit(proposalLost);
        throw Error("Unexpected cursor");
      };
    } else if (
      q.progress.read("reassessments")?.position !== 0 ||
      proposals().length !== 1 || q.observations.report()?.find((row) =>
          row.key === "reassessments"
        )?.phase !== "unfinished"
    ) throw Error("Unexpected persisted proposal");
    const positions: number[] = [], reads: string[] = [], states: string[] = [];
    // Replay the identical external decisions, including the already proposed
    // issue which is no longer eligible for a new review after restart.
    const file = path + "-reviews";
    const seed = () =>
      [1, 2].map((issue) => {
        const target = q.closedTarget(issue);
        if (!target) throw Error("Missing review target");
        return {
          ...target,
          repo: REPO,
          record: issue,
          actor: 9,
          event: 30 + issue,
          reason: "additional-info" as const,
        };
      });
    if (crash) {
      Deno.writeTextFileSync(file, JSON.stringify(seed()), { createNew: true });
    }
    const reviews = JSON.parse(Deno.readTextFileSync(file)) as ReturnType<
      typeof seed
    >;
    await monitorServices(
      q,
      {
        reassessments: {
          intervalMs: 1,
          config: {
            botId: 7,
            next: (after) => {
              positions.push(after);
              return Promise.resolve(
                after >= 2 ? null : { issue: after + 1, record: after + 1 },
              );
            },
            reviewed: (record) => reviews[record - 1] ?? null,
            request: (req) => {
              const issue = Number(new URL(req.url).pathname.split("/").pop());
              if (req.method !== "GET") {
                throw Error("Unexpected reassessment write");
              }
              reads.push("issue-" + issue);
              return Promise.resolve(
                Response.json({
                  repository_url: "https://api.github.com/repos/" + REPO,
                  number: issue,
                  state: "closed",
                  updated_at: updatedAt,
                  assignees: [],
                  closed_by: { id: 9, type: "User" },
                }),
              );
            },
            latest: (issue) => {
              reads.push("history-" + issue);
              return Promise.resolve({
                ...reviews[issue - 1],
                action: "closed",
              });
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
      crash || positions.join() !== "0,1,2" ||
      reads.join() !== "issue-2,history-2,issue-2" ||
      states.join() !== "waiting,processed,idle" ||
      proposals().map((op) => op.issue).sort().join() !== "1,2" ||
      q.history().filter((row) => row.event === "reopen-proposed").length !==
        2 ||
      q.outbox.pending("github").length || q.claimCandidate() ||
      q.progress.read("reassessments")?.position !== 0
    ) {
      throw Error("Reassessment replay mismatch");
    }
  } finally {
    clearTimeout(timer);
    q.close();
  }
}
