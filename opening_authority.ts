import type { OpeningDecision, OpeningOptions } from "./github_openings.ts";
import type { ClassificationRef } from "./github_opening_store.ts";
import { timestamp } from "./github_time.ts";
import { REPO } from "./queue.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { readBoundedBody } from "./webhook_body.ts";

const media = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
function exact(v: unknown, keys: string[]): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k));
}
type Current = Omit<OpeningDecision, "state"> & { state: "open" | "closed" };
function observation(
  v: unknown,
  authority: string,
  issue: number,
): Current | null {
  if (
    !exact(v, [
      "repo",
      "issue",
      "state",
      "assigned",
      "updatedAt",
      "author",
      "revision",
      "authority",
      "record",
      "contentDigest",
      "verdict",
    ]) ||
    v.repo !== REPO || v.issue !== issue || v.authority !== authority ||
    !positive(v.record) || !positive(v.revision) || !timestamp(v.updatedAt) ||
    typeof v.assigned !== "boolean" ||
    (v.state !== "open" && v.state !== "closed") ||
    (v.author !== "User" && v.author !== "Bot" && v.author !== "other") ||
    (v.verdict !== "normal" && v.verdict !== "security" &&
      v.verdict !== "unknown") ||
    typeof v.contentDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(v.contentDigest)
  ) return null;
  return v as Current;
}

// Opt-in interface to the trusted reviewer. Only the first operation can
// create a decision. Neither receipt lookup nor preflight initiates work.
export function openingAuthority(options: {
  origin: string;
  authority: string;
  manual: typeof fetch;
  request?: (req: Request) => Promise<Response>;
  limit: number;
  timeoutMs: number;
}) {
  const { origin, authority, manual, request = fetch, limit, timeoutMs } =
    options;
  const url = new URL(origin);
  if (
    url.protocol !== "https:" || url.origin !== origin ||
    typeof authority !== "string" || !/^[\w.:-]{1,100}$/.test(authority) ||
    !positive(limit) || limit > 100 || !positive(timeoutMs) ||
    timeoutMs > 2147483647 ||
    typeof request !== "function" || typeof manual !== "function"
  ) throw Error("Invalid opening authority");
  const base = origin + "/v1/openings/";
  async function exchange(
    path: string,
    stop: AbortSignal,
    data?: object,
  ): Promise<unknown> {
    try {
      return await beforeDeadline(
        performance.now() + timeoutMs,
        async (signal) => {
          const target = base + path;
          const headers = new Headers({
            accept: "application/json",
            "accept-encoding": "identity",
          });
          if (data) headers.set("content-type", "application/json");
          const response = await request(
            new Request(target, {
              method: data ? "POST" : "GET",
              body: data ? JSON.stringify(data) : undefined,
              headers,
              redirect: "error",
              cache: "no-store",
              credentials: "omit",
              signal,
            }),
          );
          try {
            if (
              signal.aborted || response.status !== 200 ||
              response.redirected ||
              (response.url && response.url !== target) ||
              !response.body || response.headers.has("content-range") ||
              !media.test(response.headers.get("content-type") ?? "")
            ) return null;
            const body = new Request(target, {
              method: "POST",
              signal,
              headers: response.headers,
              body: response.body,
            });
            const bytes = await readBoundedBody(body, 8192, timeoutMs, media);
            if (typeof bytes === "number") return null;
            return JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            );
          } finally {
            if (!response.bodyUsed) {
              void response.body?.cancel().catch(() => {});
            }
          }
        },
        stop,
      );
    } catch {
      return null;
    }
  }
  const receipt = (issue: number, ref: ClassificationRef, raw: unknown) => {
    const fields = ["authority", "reservation", "step", "state"];
    if (
      raw && typeof raw === "object" && "state" in raw &&
      raw.state === "decided"
    ) fields.push("decision");
    if (
      !exact(raw, fields) || raw.authority !== authority ||
      raw.reservation !== ref.reservation ||
      raw.step !== ref.step
    ) return null;
    const id = { authority, reservation: ref.reservation, step: ref.step };
    if (raw.state === "never-started") {
      return { ...id, state: "never-started" as const };
    }
    if (raw.state !== "decided") return null;
    const value = observation(raw.decision, authority, issue);
    return value?.state === "open"
      ? {
        ...id,
        state: "decided" as const,
        decision: { ...value, state: "open" as const },
      }
      : null;
  };
  const path = (ref: ClassificationRef) => {
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
        .test(ref.reservation) || ![1, 2].includes(ref.step)
    ) throw Error("Invalid opening request");
    return "requests/" + ref.reservation + "/" + ref.step;
  };
  const openings: OpeningOptions = {
    authority,
    limit,
    timeoutMs,
    request: manual,
    reportFormat: "manual-v1",
    async classify(subject, signal, ref) {
      const { repo, issue, assigned, author, state, revision, updatedAt } =
        subject;
      const raw = await exchange(path(ref), signal, {
        authority,
        repo,
        issue,
        assigned,
        author,
        state,
        revision,
        updatedAt,
      });
      const result = receipt(issue, ref, raw);
      return result?.state === "decided" ? result.decision : null;
    },
    async lookup(subject, signal, ref) {
      return receipt(subject.issue, ref, await exchange(path(ref), signal));
    },
  };
  async function automatic(issue: number, signal: AbortSignal) {
    if (!positive(issue)) return null;
    return observation(
      await exchange("current/" + issue, signal),
      authority,
      issue,
    );
  }
  return {
    openings,
    readOpening: { manual, automatic },
    activeIssue: { request: manual, automatic },
  };
}
