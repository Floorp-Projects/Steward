import { validateAging } from "./aging_alerts.ts";
import { reviewFormalPage } from "./formal_monitor.ts";
import { type OpeningOptions, reviewOpenings } from "./github_openings.ts";
import { importBacklogPage } from "./github_scheduling.ts";
import { reviewAnswer } from "./github_answers.ts";
import { deliverServices, type Services } from "./service_delivery.ts";
import type { Queue } from "./queue.ts";
import type { Target } from "./outbox.ts";

type ServicesByName = {
  aging: { thresholdSeconds: number; limit: number };
  backlog: { request: typeof fetch };
  openings: Omit<OpeningOptions, "after">;
  answers: Omit<Parameters<typeof reviewAnswer>[2], "signal">;
  formal: Omit<Parameters<typeof reviewFormalPage>[1], "after">;
  delivery: Services;
};
type Name = keyof ServicesByName;
type Schedule = {
  [K in Name]?: { intervalMs: number; config: ServicesByName[K] };
};
type Status = {
  target?: Target;
  service: Name;
  state: "processed" | "waiting" | "unavailable" | "idle";
};

// Each loop has an independent cursor, deadline policy and wait. Never
// abandon an in-flight write or treat a reporting failure as a failed write.
// A restart scans from the beginning, relying on the durable case ledgers.
export async function monitorServices(
  q: Queue,
  schedule: Schedule,
  signal: AbortSignal,
  record: (status: Status) => void,
) {
  const { aging, backlog, openings, answers, formal, delivery } = schedule;
  const tasks: {
    service: Name;
    target?: Target;
    intervalMs: number;
    run: () => Promise<Status["state"]>;
  }[] = [];
  function add(
    name: Name,
    intervalMs: number,
    run: () => Promise<Status["state"]>,
    target?: Target,
  ) {
    if (
      !Number.isSafeInteger(intervalMs) || intervalMs < 1 ||
      intervalMs > 0x7fffffff
    ) throw Error("Invalid interval");
    tasks.push({ service: name, target, intervalMs, run });
  }
  let page = 1, opening = 0, answer = 0, qa = 0;
  if (aging) {
    const { thresholdSeconds, limit } = aging.config;
    validateAging(thresholdSeconds, limit);
    let cursor = 0;
    add("aging", aging.intervalMs, () => {
      const result = q.agingAlerts.scan(thresholdSeconds, limit, cursor);
      cursor = result.next ?? 0;
      return Promise.resolve(result.added ? "processed" : "idle");
    });
  }
  if (backlog) {
    add("backlog", backlog.intervalMs, async () => {
      const result = await importBacklogPage(q, page, {
        request: backlog.config.request,
        signal,
      });
      page = result.nextPage ?? 1;
      return result.added ? "processed" : "idle";
    });
  }
  if (openings) {
    add("openings", openings.intervalMs, async () => {
      const r = await reviewOpenings(
        q,
        { ...openings.config, after: opening },
        signal,
      );
      opening = r.next ?? 0;
      return r.held || r.stopped
        ? "waiting"
        : r.queued + r.assigned + r.isolated
        ? "processed"
        : "idle";
    });
  }
  if (answers) {
    add("answers", answers.intervalMs, async () => {
      const comment = q.github.answers.list(answer)[0];
      if (!comment) {
        answer = 0;
        return "idle";
      }
      answer = comment;
      const r = await reviewAnswer(q, comment, { ...answers.config, signal });
      return r === "unconfirmed" || r === "stale" ? "waiting" : "processed";
    });
  }
  if (formal) {
    add("formal", formal.intervalMs, async () => {
      const r = await reviewFormalPage(
        q,
        { ...formal.config, after: qa },
        signal,
      );
      qa = r.next ?? 0;
      return r.unavailable || r.pending || r.stale || r.stopped
        ? "waiting"
        : r.review + r.invalidated + r.merged + r.requeued
        ? "processed"
        : "idle";
    });
  }
  if (delivery) {
    const { tracking, knowledge, github, discord } = delivery.config;
    const targets: Target[] = [];
    if (tracking) targets.push("jira");
    if (tracking || knowledge) targets.push("confluence");
    if (github) targets.push("github");
    if (discord) targets.push("discord");
    if (!targets.length) throw Error("No delivery destination configured");
    for (const target of targets) {
      add("delivery", delivery.intervalMs, async () => {
        await deliverServices(
          q,
          {
            ...delivery.config,
            formal: formal?.config.inputs ?? delivery.config.formal,
          },
          signal,
          target,
        );
        return (target === "discord" && discord?.replies?.inputs.respond &&
            discord.replies.inbox.hasStagedReplies()) ||
            (target === "jira" && q.jira.waiting() > 0) ||
            (target === "github" && q.github.branches.waiting() > 0) ||
            q.outbox.deliverySummary(target).some((r) => r.pending)
          ? "waiting"
          : "idle";
      }, target);
    }
  }
  if (!tasks.length) throw Error("No service configured");
  await Promise.all(
    tasks.map(async ({ service, target, intervalMs, run }) => {
      let reporting = false;
      while (!signal.aborted) {
        let state: Status["state"] = "waiting";
        try {
          const mode = q.mode();
          if (
            mode === "running" || (service === "delivery" && mode === "paused")
          ) state = await run();
        } catch {
          state = "unavailable";
        }
        if (signal.aborted) return;
        if (!reporting) {
          reporting = true;
          void Promise.resolve().then(() => record({ service, state, target }))
            .catch(
              () => {},
            ).finally(() => reporting = false);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, intervalMs);
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }),
  );
}
