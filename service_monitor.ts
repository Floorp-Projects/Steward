import { type RankingOptions, rankingPage } from "./priority_monitor.ts";
import { type CapacityWatch, capacityWatch } from "./artifact_capacity.ts";
import { confirmOwnTransition } from "./github_transitions.ts";
import {
  reassessClosed,
  type ReassessmentSource,
} from "./github_reassessment.ts";
import { bounded } from "./github_http.ts";
import type { ThreadAuthority } from "./discord_creation.ts";
import type { SweepResult } from "./service_observations.ts";
import type { Sweep } from "./service_progress.ts";
import { validateAging } from "./aging_alerts.ts";
import { reviewFormalPage } from "./formal_monitor.ts";
import { type OpeningOptions, reviewOpenings } from "./github_openings.ts";
import { importBacklogPage, reviewActiveIssue } from "./github_scheduling.ts";
import { reviewAnswer } from "./github_answers.ts";
import { deliverServices, type Services } from "./service_delivery.ts";
import type { Queue } from "./queue.ts";
import type { Target } from "./outbox.ts";

type ServicesByName = {
  ranking: RankingOptions;
  archive: CapacityWatch;
  aging: { thresholdSeconds: number; limit: number };
  backlog: { request: typeof fetch };
  activeIssue: Omit<Parameters<typeof reviewActiveIssue>[1], "signal">;
  openings: Omit<OpeningOptions, "after">;
  transitions: Parameters<typeof confirmOwnTransition>[2];
  reassessments: ReassessmentSource & {
    // Next active review in increasing record order, or null to wrap.
    next(
      after: number,
      signal: AbortSignal,
    ): Promise<{ record: number; issue: number } | null>;
  };
  answers: Omit<Parameters<typeof reviewAnswer>[2], "signal">;
  formal: Omit<Parameters<typeof reviewFormalPage>[1], "after">;
  delivery: Services;
  discordThreads: ThreadAuthority;
};
type Name = keyof ServicesByName;
type Schedule = {
  [K in Name]?: { intervalMs: number; config: ServicesByName[K] };
};
type Status = {
  target?: Target;
  service: Name;
  state: SweepResult;
};

// Each loop has an independent cursor, deadline policy and wait. Never
// abandon an in-flight write or treat a reporting failure as a failed write.
// Save a page only after the ledger updates. A crash can repeat the page.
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
  function sweep(
    service: Sweep,
    ms: number,
    visit: (
      position: number,
      until: number | null,
    ) => Promise<
      { next: number | null; state: Status["state"]; stopped?: boolean }
    >,
  ) {
    add(service, ms, async () => {
      if (signal.aborted) return "waiting";
      const from = q.progress.page(service);
      if (!from || signal.aborted) return "waiting";
      let result;
      try {
        result = await visit(
          from.visit,
          from.visit === from.position ? null : from.revisit?.until ?? null,
        );
      } catch (error) {
        if (!signal.aborted) q.progress.failed(from);
        throw error;
      }
      if (
        signal.aborted || result.stopped ||
        !q.progress.advance(from, result.next)
      ) return "waiting";
      return result.state;
    });
  }
  if (schedule.archive) {
    const { intervalMs, config } = schedule.archive;
    add("archive", intervalMs, capacityWatch(config, signal));
  }
  if (schedule.ranking) {
    const { intervalMs, config } = schedule.ranking;
    sweep("ranking", intervalMs, rankingPage(q, config, signal));
  }
  if (aging) {
    const { thresholdSeconds, limit } = aging.config;
    validateAging(thresholdSeconds, limit);
    sweep("aging", aging.intervalMs, (cursor) => {
      const result = q.agingAlerts.scan(thresholdSeconds, limit, cursor);
      return Promise.resolve({
        next: result.next,
        state: result.added ? "processed" : "idle",
      });
    });
  }
  if (schedule.activeIssue) {
    const { config, intervalMs } = schedule.activeIssue;
    const { request, automatic } = config;
    if (
      typeof request !== "function" ||
      (automatic !== undefined && typeof automatic !== "function")
    ) {
      throw Error("Invalid active Issue reader");
    }
    add(
      "activeIssue",
      intervalMs,
      () => reviewActiveIssue(q, { request, signal, automatic }),
    );
  }
  if (backlog) {
    sweep("backlog", backlog.intervalMs, async (page) => {
      const result = await importBacklogPage(q, page, {
        request: backlog.config.request,
        signal,
      });
      return {
        next: result.nextPage,
        state: result.added || result.held ? "processed" : "idle",
      };
    });
  }
  if (openings) {
    sweep("openings", openings.intervalMs, async (opening) => {
      const r = await reviewOpenings(
        q,
        { ...openings.config, after: opening },
        signal,
      );
      return {
        next: r.next,
        stopped: r.stopped,
        state: r.held || r.stopped
          ? "waiting"
          : r.queued + r.assigned + r.isolated
          ? "processed"
          : "idle",
      };
    });
  }
  if (answers) {
    sweep("answers", answers.intervalMs, async (answer) => {
      const comment = q.github.answers.list(answer)[0];
      if (!comment) return { next: null, state: "idle" };
      const r = await reviewAnswer(q, comment, { ...answers.config, signal });
      return {
        next: comment,
        state: r === "unconfirmed" || r === "stale" ? "waiting" : "processed",
      };
    });
  }
  const { transitions, reassessments } = schedule;
  if (transitions || reassessments) {
    const bots = new Set<number>();
    for (
      const config of [
        transitions?.config,
        reassessments?.config,
        answers?.config,
        delivery?.config.github,
      ]
    ) {
      if (!config) continue;
      if (!Number.isSafeInteger(config.botId) || config.botId < 1) {
        throw Error("Invalid GitHub bot");
      }
      bots.add(config.botId);
    }
    if (bots.size !== 1) throw Error("Inconsistent GitHub bot");
  }
  if (transitions) {
    sweep("transitions", transitions.intervalMs, async (after) => {
      const issue = q.github.stateWrites.nextNotice(
        after,
        transitions.config.botId,
      );
      if (issue === null) return { next: null, state: "idle" };
      const confirmed = await confirmOwnTransition(
        q,
        issue,
        transitions.config,
        signal,
      );
      return { next: issue, state: confirmed ? "processed" : "waiting" };
    });
  }
  if (reassessments) {
    const source = reassessments.config;
    sweep("reassessments", reassessments.intervalMs, async (after, until) => {
      const mode = q.modeRevision();
      const entry = await bounded((stop) => source.next(after, stop), signal);
      if (entry === null) {
        return {
          next: null,
          state: q.github.followups.needsAttention() ? "waiting" : "idle",
        };
      }
      const { record, issue } = entry;
      if (
        !Number.isSafeInteger(record) || record <= after ||
        !Number.isSafeInteger(issue) || issue < 1
      ) throw Error("Invalid review position");
      if (signal.aborted || mode !== q.modeRevision()) {
        return { next: null, state: "waiting", stopped: true };
      }
      // Earlier active records may have disappeared. Leave a replacement
      // beyond the captured range to the uninterrupted forward pass.
      if (until !== null && record > until) {
        return { next: null, state: "idle" };
      }
      const result = await reassessClosed(q, issue, record, source, signal);
      return {
        next: record,
        state: result === "held" ? "waiting" : "processed",
      };
    });
  }
  if (formal) {
    sweep("formal", formal.intervalMs, async (qa) => {
      const r = await reviewFormalPage(
        q,
        { ...formal.config, after: qa },
        signal,
      );
      return {
        next: r.next,
        stopped: r.stopped,
        state: r.blocked || r.unavailable || r.pending || r.stale || r.stopped
          ? "waiting"
          : r.review + r.invalidated + r.merged + r.requeued
          ? "processed"
          : "idle",
      };
    });
  }
  const creation = schedule.discordThreads;
  if (creation) {
    const store = delivery?.config.discord?.store;
    const authority = creation.config;
    if (
      !store || authority.guarantee !== "exclusive-conditional-create" ||
      !Number.isSafeInteger(authority.timeoutMs) || authority.timeoutMs < 1 ||
      authority.timeoutMs > 2147483647
    ) throw Error("Invalid Discord creation configuration");
    sweep("discordThreads", creation.intervalMs, async (after) => {
      const issue = q.outbox.nextDiscordOpening(after);
      const result = issue === null || store.threads.get(issue)
        ? null
        : await store.creations.provision(q, issue, authority, signal);
      return {
        next: issue,
        state: result === "ready" ? "processed" : result ? "waiting" : "idle",
      };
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
        return (target === "discord" && discord?.store.waiting()) ||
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
      const key = service === "delivery" ? target! : service;
      const watch = q.observations.watch(key, intervalMs);
      const inboxStore = target === "discord"
        ? delivery?.config.discord?.store
        : undefined;
      const intake = inboxStore
        ? q.observations.watch("discordInbox", intervalMs)
        : undefined;
      const posts = inboxStore
        ? q.observations.watch("discordPosts", intervalMs)
        : undefined;
      // A disabled creator can still have a pending claim from a prior run.
      const offline = inboxStore && !creation
        ? q.observations.watch("discordThreads", intervalMs)
        : undefined;
      let observedPending = false;
      try {
        while (!signal.aborted) {
          if (offline && inboxStore) {
            try {
              const pending = inboxStore.creations.pending();
              if (pending || observedPending) {
                offline.start()(pending ? "unconfirmed" : "suspended");
              }
              observedPending = pending;
            } catch {
              offline.start()("unavailable");
            }
          }
          if (inboxStore && intake) {
            let result:
              | "unavailable"
              | ReturnType<typeof inboxStore.inboxState>;
            try {
              result = inboxStore.inboxState(q.outbox);
            } catch {
              result = "unavailable";
            }
            if (result) intake.start()(result);
          }
          const finish = watch.start();
          let suspended = false;
          let state: Status["state"] = "waiting";
          try {
            const mode = q.mode();
            if (
              service === "archive" || mode === "running" ||
              ((service === "delivery" || service === "activeIssue") &&
                mode === "paused")
            ) state = await run();
            else suspended = true;
            // A mode transition may have invalidated the sweep cursor while
            // a write was in flight. Read only the local ledger during stops.
            if (
              service === "discordThreads" &&
              delivery?.config.discord?.store.creations.pending()
            ) {
              suspended = false;
              state = "unconfirmed";
            }
          } catch {
            state = "unavailable";
          }
          if (signal.aborted) return;
          if (posts && inboxStore) {
            const report = posts.start();
            try {
              report(inboxStore.postState());
            } catch {
              report("unavailable");
            }
          }
          finish(suspended ? "suspended" : state);
          if (!reporting) {
            reporting = true;
            void Promise.resolve().then(() =>
              record({ service, state, target })
            )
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
      } finally {
        offline?.stop();
        intake?.stop();
        posts?.stop();
        watch.stop();
      }
    }),
  );
}
