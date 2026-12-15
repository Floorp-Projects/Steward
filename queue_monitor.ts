import { formalConfiguration } from "./formal_configuration.ts";
import { priorityAuthority } from "./priority_authority.ts";
import { reassessmentAuthority } from "./reassessment_authority.ts";
import { transitionAuthority } from "./github_observation.ts";
import { answerAuthority } from "./answer_authority.ts";
import { validateAging } from "./aging_alerts.ts";
import { openingAuthority } from "./opening_authority.ts";
import type { AuthorityRequest } from "./authority_json.ts";
import {
  configuredInstallation,
  openExistingIntake,
} from "./existing_queue.ts";
import { monitorServices } from "./service_monitor.ts";
import type { SweepResult } from "./service_observations.ts";

type Schedule = Parameters<typeof monitorServices>[1];
function positive(value: string) {
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Error("Invalid monitor option");
  }
  return Number(value);
}

function schedule(
  args: string[],
  request: typeof fetch,
  review: AuthorityRequest,
): Schedule | ((q: ReturnType<typeof openExistingIntake>) => Schedule) {
  const [service, path, ms] = args;
  const intervalMs = positive(ms);
  if (!path || intervalMs > 0x7fffffff) throw Error("Invalid queue schedule");
  if (service === "formal" && args.length === 4) {
    const bind = formalConfiguration(args[3], request, review);
    return (q) => ({ formal: { intervalMs, config: bind(q) } });
  }
  if (
    (service === "answers" || service === "transitions" ||
      service === "reassessments") && args.length === 7
  ) {
    const options = {
      origin: args[3],
      authority: args[4],
      timeoutMs: positive(args[5]),
      botId: positive(args[6]),
      github: request,
      request: review,
    };
    if (service === "reassessments") {
      return {
        reassessments: { intervalMs, config: reassessmentAuthority(options) },
      };
    }
    return service === "answers"
      ? { answers: { intervalMs, config: answerAuthority(options) } }
      : { transitions: { intervalMs, config: transitionAuthority(options) } };
  }
  if (service === "ranking" && args.length === 9) {
    const config = priorityAuthority({
      origin: args[3],
      authority: args[4],
      timeoutMs: positive(args[5]),
      limit: positive(args[6]),
      file: args[7],
      policy: args[8],
      request: review,
    });
    return { ranking: { intervalMs, config } };
  }
  if (service === "aging" && args.length === 5) {
    const thresholdSeconds = positive(args[3]), limit = positive(args[4]);
    validateAging(thresholdSeconds, limit);
    return { aging: { intervalMs, config: { thresholdSeconds, limit } } };
  }
  if (
    (service === "openings" && args.length === 7) ||
    (service === "verifiedActive" && args.length === 6)
  ) {
    const client = openingAuthority({
      origin: args[3],
      authority: args[4],
      manual: request,
      request: review,
      timeoutMs: positive(args[5]),
      limit: service === "openings" ? positive(args[6]) : 1,
    });
    return service === "openings"
      ? { openings: { intervalMs, config: client.openings } }
      : { activeIssue: { intervalMs, config: client.activeIssue } };
  }
  if (args.length === 3 && typeof request === "function") {
    if (service === "backlog") {
      return { backlog: { intervalMs, config: { request } } };
    }
    if (service === "activeIssue") {
      return { activeIssue: { intervalMs, config: { request } } };
    }
  }
  throw Error("Invalid queue monitor");
}

// Only the explicit openings schedule can request a new classification.
// No schedule here starts a worker or publishes case updates.
export async function watchQueue(
  args: string[],
  signal: AbortSignal,
  report: (state: SweepResult) => void,
  request: typeof fetch = fetch,
  review: AuthorityRequest = request,
  installation?: number,
) {
  const config = schedule(args, request, review);
  if (signal.aborted) return;
  const q = openExistingIntake(args[1], installation);
  try {
    await monitorServices(
      q,
      typeof config === "function" ? config(q) : config,
      signal,
      ({ state }) => report(state),
    );
  } finally {
    q.close();
  }
}
export async function queueMonitorMain(args: string[]) {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const signals: Deno.Signal[] = Deno.build.os === "windows"
    ? ["SIGINT"]
    : ["SIGINT", "SIGTERM"];
  for (const signal of signals) Deno.addSignalListener(signal, cancel);
  try {
    let previous: SweepResult | undefined;
    await watchQueue(
      args,
      stop.signal,
      (state) => {
        if (state !== previous) console.log(JSON.stringify({ state }));
        previous = state;
      },
      fetch,
      fetch,
      configuredInstallation(),
    );
  } catch {
    console.error("Queue monitor unavailable.");
    Deno.exitCode = 1;
  } finally {
    for (const signal of signals) Deno.removeSignalListener(signal, cancel);
  }
}
if (import.meta.main) await queueMonitorMain(Deno.args);
