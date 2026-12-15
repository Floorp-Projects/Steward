import { DatabaseSync } from "node:sqlite";
import { initializeChannel } from "../manager_channel.ts";
import { runManagedRoles } from "../managed_roles.ts";
import { type Queue, REPO } from "../queue.ts";
import { sequence } from "../role_ledger.ts";
import { driverFixture } from "./role_fixture.ts";
import { eq } from "./signed_case.ts";

const updatedAt = "2026-12-01T00:00:00Z";
export function roleOptions(
  issue: number,
  signal: AbortSignal,
  observed: () => void,
) {
  return {
    contract: {
      contract: "fixture",
      unit: "included",
      maxAgeMs: 5000,
      read: (nonce: string) =>
        Promise.resolve({
          nonce,
          contract: "fixture",
          unit: "included",
          active: true as const,
          paidFallback: false as const,
          remaining: 1,
          asOf: Date.now(),
          expires: Date.now() + 5000,
        }),
    },
    intervalMs: 10,
    observationMs: 2000,
    preparationMs: 2000,
    signal,
    observe: () => {
      observed();
      return Promise.resolve({ quotaAvailable: true });
    },
    quotaAvailable: () => true,
    request: () =>
      Promise.resolve(
        Response.json({
          repository_url: "https://api.github.com/repos/" + REPO,
          number: issue,
          updated_at: updatedAt,
          state: "open",
          assignees: [],
        }),
      ),
  };
}
export function receiveRole(q: Queue, issue: number) {
  const state = {
    issue,
    assigned: false,
    state: "open",
    updatedAt,
  } as const;
  q.github.observe({
    ...state,
    delivery: "roles-" + issue,
    action: "opened",
  });
  q.github.confirm(issue, 1, "normal", { ...state, author: "User" });
}
export async function exerciseRoles(
  q: Queue,
  target: Parameters<typeof runManagedRoles>[0],
) {
  receiveRole(q, 7);
  const { driver, openedRoles } = driverFixture();
  let prepared = 0, observed = 0;
  async function run(
    input: typeof target,
    mode: "start" | "restart" | "cancel" = "start",
  ) {
    const stop = new AbortController();
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      stop.abort();
    }, 6000);
    try {
      await runManagedRoles(input, {
        ...roleOptions(
          mode === "cancel" ? 8 : 7,
          stop.signal,
          () => observed++,
        ),
        prepare() {
          prepared++;
          if (mode === "cancel") return new Promise(() => {});
          return Promise.resolve(driver);
        },
        record: () => {
          if (
            mode === "restart" ||
            (mode === "cancel"
              ? q.get(8)?.stage === "working"
              : q.get(7)?.stage === "qa")
          ) stop.abort();
        },
      });
      eq(expired, false);
    } finally {
      clearTimeout(timeout);
    }
  }
  for (
    const wrong of [{ ...target, installation: 8 }, {
      ...target,
      binding: { ...target.binding, lineage: crypto.randomUUID() },
    }]
  ) {
    eq(await run(wrong).then(() => false, () => true), true);
    eq(observed, 0);
    eq(q.get(7)?.attempt, 0);
  }
  await run(target);
  eq(q.get(7)?.stage, "qa");
  eq(q.occupied(), false);
  const before = observed;
  // A valid registration for another manager must fail even if the queue
  // is idle and that manager's own channel matches the registration.
  const channelPath = Deno.makeTempFileSync({ dir: ".test" });
  const binding = { ...target.binding, lineage: crypto.randomUUID() };
  try {
    const transport = new DatabaseSync(channelPath);
    try {
      initializeChannel(transport, binding);
    } finally {
      transport.close();
    }
    const reason = await run({ ...target, channelPath, binding }, "restart")
      .then(() => null, (error) => error.message);
    eq(reason, "Unexpected queue manager");
    eq(observed, before);
  } finally {
    Deno.removeSync(channelPath + ".supervisor.lock");
    Deno.removeSync(channelPath);
  }
  await run(target, "restart");
  eq(observed > before, true);
  eq(q.get(7)?.stage, "qa");
  eq(q.get(7)?.attempt, 1);
  eq(prepared, 1);
  receiveRole(q, 8);
  await run(target, "cancel");
  eq(prepared, 2);
  eq(q.occupied(), false);
  eq(q.get(8)?.hold, "interrupted");
  await run(target, "restart");
  eq(q.get(8)?.attempt, 1);
  eq(prepared, 2);
  // The separate queue connection must still be able to request an emergency
  // while the owner holds both locks and neither provider responds.
  receiveRole(q, 9);
  receiveRole(q, 10);
  const emergency = new AbortController();
  let requested = false, interrupted = false, stopped = false;
  const timeout = setTimeout(() => emergency.abort(), 5000);
  try {
    const options = roleOptions(9, emergency.signal, () => observed++);
    await runManagedRoles(target, {
      ...options,
      observationMs: 15000,
      preparationMs: 15000,
      observe() {
        if (!q.occupied()) return options.observe();
        requested = q.requestMode("emergency");
        return new Promise(() => {});
      },
      prepare(_, signal) {
        signal.addEventListener("abort", () => interrupted = true, {
          once: true,
        });
        return new Promise(() => {});
      },
      record(state) {
        if (state === "stopped") {
          stopped = true;
          emergency.abort();
        }
      },
    });
  } finally {
    clearTimeout(timeout);
  }
  eq(requested, true);
  eq(stopped, true);
  eq(interrupted, true);
  eq(q.mode(), "emergency");
  eq(q.occupied(), false);
  eq(q.get(9)?.hold, "interrupted");
  await run(target, "restart");
  eq(q.get(10)?.attempt, 0);
  eq(openedRoles.join(), sequence.join());
}
