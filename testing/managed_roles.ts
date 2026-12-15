import { DatabaseSync } from "node:sqlite";
import { initializeChannel } from "../manager_channel.ts";
import { runManagedRoles } from "../managed_roles.ts";
import { type Queue, REPO } from "../queue.ts";
import { sequence } from "../role_ledger.ts";
import { driverFixture } from "./role_fixture.ts";
import { eq } from "./signed_case.ts";

export async function exerciseRoles(
  q: Queue,
  target: Parameters<typeof runManagedRoles>[0],
) {
  const updatedAt = "2026-12-01T00:00:00Z";
  function receive(issue: number) {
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
  receive(7);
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
        contract: {
          contract: "fixture",
          unit: "included",
          maxAgeMs: 5000,
          read: (nonce) =>
            Promise.resolve({
              nonce,
              contract: "fixture",
              unit: "included",
              active: true,
              paidFallback: false,
              remaining: 1,
              asOf: Date.now(),
              expires: Date.now() + 5000,
            }),
        },
        intervalMs: 10,
        observationMs: 2000,
        preparationMs: 2000,
        signal: stop.signal,
        observe: () => {
          observed++;
          return Promise.resolve({ quotaAvailable: true });
        },
        quotaAvailable: () => true,
        request: () =>
          Promise.resolve(
            Response.json({
              repository_url: "https://api.github.com/repos/" + REPO,
              number: mode === "cancel" ? 8 : 7,
              updated_at: updatedAt,
              state: "open",
              assignees: [],
            }),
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
    Deno.removeSync(channelPath);
  }
  await run(target, "restart");
  eq(observed > before, true);
  eq(q.get(7)?.stage, "qa");
  eq(q.get(7)?.attempt, 1);
  eq(prepared, 1);
  receive(8);
  await run(target, "cancel");
  eq(prepared, 2);
  eq(q.occupied(), false);
  eq(q.get(8)?.hold, "interrupted");
  await run(target, "restart");
  eq(q.get(8)?.attempt, 1);
  eq(prepared, 2);
  eq(openedRoles.join(), sequence.join());
}
