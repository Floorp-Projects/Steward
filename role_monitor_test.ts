import { Queue, REPO } from "./queue.ts";
import type { RoleDriver } from "./role_flow.ts";
import { monitorRoles } from "./role_monitor.ts";
import { Supervisor } from "./supervisor.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

type Options = Parameters<typeof monitorRoles>[1];
function setup() {
  const q = new Queue(),
    host = new MockGVisor(),
    supervisor = new Supervisor(q, host);
  const stop = new AbortController();
  const updatedAt = "2026-12-01T00:00:00Z";
  const state = {
    issue: 1,
    state: "open",
    assigned: false,
    updatedAt,
  } as const;
  q.github.observe({ ...state, delivery: "start", action: "opened" });
  q.github.confirm(1, 1, "normal", { ...state, author: "User" });
  const reports: string[] = [];
  const options: Options = {
    preparationMs: 1000,
    observationMs: 500,
    intervalMs: 2,
    signal: stop.signal,
    observe: () => Promise.resolve({ quotaAvailable: true }),
    quotaAvailable: () => true,
    request: () =>
      Promise.resolve(Response.json({
        number: 1,
        repository_url: "https://api.github.com/repos/" + REPO,
        state: "open",
        assignees: [],
        updated_at: updatedAt,
      })),
    record: (state) => reports.push(state),
    prepare: () => new Promise(() => {}),
  };
  let opened = 0;
  const driver: Omit<RoleDriver, "signal"> = {
    actors: { triage: 1, investigate: 2, implement: 3, verify: 4, review: 4 },
    cwd: "/work",
    report: "synthetic",
    checkpoint: "saved",
    quotaAvailable: () => true,
    open() {
      opened++;
      throw Error("Unexpected launch");
    },
    inspect: () => Promise.resolve(null),
  };
  return {
    q,
    host,
    supervisor,
    stop,
    reports,
    options,
    driver,
    opened: () => opened,
  };
}

for (const scenario of ["late", "monitor", "service", "peer", "emergency"]) {
  Deno.test(
    "準備の応答待ちでも監視を続け後着した担当を起動しない " + scenario,
    async () => {
      const { q, host, supervisor, stop, options, driver, opened, reports } =
        setup();
      const pending = Promise.withResolvers<typeof driver>();
      let available = true, waits = 0;
      let lifetime!: AbortSignal;
      options.quotaAvailable = () => available;
      options.prepare = (_, signal) => {
        lifetime = signal;
        return pending.promise;
      };
      try {
        await monitorRoles(supervisor, options, async () => {
          if (++waits === 1) {
            eq(q.get(1)?.stage, "working");
            switch (scenario) {
              case "late":
                available = false;
                pending.resolve(driver);
                break;
              case "monitor":
                available = false;
                break;
              case "service":
                host.confirm = false;
                stop.abort();
                break;
              case "emergency":
                q.requestMode("emergency");
                break;
              case "peer":
                q.requestMode("emergency");
                eq(new Worker(q, host).recover("1/1"), true);
                break;
            }
          } else {
            eq(lifetime.aborted, true);
            stop.abort();
          }
          await Promise.resolve();
        });
        eq(lifetime.aborted, true);
        pending.resolve(driver);
        await Promise.resolve();
        eq(opened(), 0);
        eq(q.get(1)?.attempt, 1);
        eq(reports[0], "started");
        if (scenario === "service") {
          eq(q.occupied(), true);
          host.confirm = true;
          eq(supervisor.recoverPending(), "stopped");
        }
        eq(
          q.get(1)?.hold,
          ["late", "monitor"].includes(scenario) ? "quota" : "interrupted",
        );
      } finally {
        q.close();
      }
    },
  );
}

for (const scenario of ["timeout", "failed", "unconfirmed"]) {
  Deno.test(
    "準備期限・準備障害は保留し、GitHub 照合が失敗したら準備も始めない " +
      scenario,
    async () => {
      const { q, supervisor, stop, options, opened } = setup();
      options.preparationMs = 15;
      let starts = 0;
      options.prepare = () => {
        starts++;
        if (scenario === "failed") throw Error("private detail");
        return new Promise(() => {});
      };
      if (scenario === "unconfirmed") {
        options.request = () => Promise.reject(Error("unavailable"));
      }
      try {
        await monitorRoles(supervisor, options, async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          stop.abort();
        });
        eq(opened(), 0);
        eq(starts, scenario === "unconfirmed" ? 0 : 1);
        eq(q.get(1)?.stage, scenario === "unconfirmed" ? "queued" : "blocked");
        eq(q.get(1)?.hold, scenario === "timeout" ? "interrupted" : null);
        eq(JSON.stringify(q.history()).includes("private detail"), false);
      } finally {
        q.close();
      }
    },
  );
}

Deno.test("監視間隔より短い管理側の上限も準備中から適用し、後着した設定で起動しない", async () => {
  const { q, host, supervisor, options, stop, driver, opened } = setup();
  Object.assign(host, {
    limits: { cpu: 1, memoryMiB: 128, diskMiB: 128, seconds: 0.08 },
  });
  let cancelled = false, observed = "";
  options.prepare = (_, signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        cancelled = true;
        resolve(driver);
      }, { once: true });
    });
  try {
    await monitorRoles(supervisor, options, async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      observed = [
        cancelled,
        q.get(1)?.stage,
        q.get(1)?.hold,
        !!host.active,
        opened(),
      ].join(",");
      stop.abort();
    });
    eq(observed, "true,blocked,interrupted,false,0");
  } finally {
    q.close();
  }
});
