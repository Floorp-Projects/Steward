import type { Checkpoints } from "./checkpoints.ts";
import type { Job, Queue } from "./queue.ts";
import { key } from "./worker.ts";
import { validGeneration } from "./workspace_manager.ts";

type Origin = {
  lineage: string;
  source: string;
  sha: string;
  author: number;
  decisionId: number | null;
};
type Change = Origin & { base: string; digest: string };
type Plan = { approval: number; next: string; condition: string };
type Review = Change & { destination: string | null; nonce: string };
type Destination = { lineage: string; generation: string; base: string };
type Installation = Destination & {
  source: string;
  sha: string;
  digest: string;
  approval: number;
};
type Snapshot =
  | (Destination & { state: "clean" })
  | (Installation & { state: "restored" });

// The trusted manager selects only the change for the attested commit, never
// a workspace archive, ACP transcript, credential, file name or command.
// review is an independent, current approval source. It binds the exact
// projection to the source commit and evaluates the condition anew for each
// destination. It is neither a model response nor formal QA.
export interface WorkspaceHandoff {
  store: Checkpoints;
  // Must be the same manager identity used at claim and retirement.
  lineage: string;
  maxBytes: number;
  capture(origin: Readonly<Origin>, signal: AbortSignal): Promise<
    Origin & { base: string; bytes: Uint8Array }
  >;
  review(request: Readonly<Review>, signal: AbortSignal): Promise<
    Review & Plan & { approved: true; eligible: boolean; validUntil: number }
  >;
  // Inspect the effective state, independently of the install response.
  inspect(
    destination: Readonly<Destination>,
    signal: AbortSignal,
  ): Promise<Snapshot>;
  // The manager must atomically require a live, fresh generation at this
  // exact base and a still-valid approval. Fence delayed calls on retirement.
  // Only one immutable installation is permitted per generation.
  install(
    target: Readonly<Installation>,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<void>;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw Error("Unconfirmed workspace handoff");
}
function matches<T extends object>(expected: T, actual: T) {
  return !!actual && Object.keys(expected).every((name) => {
    const k = name as keyof T;
    return actual[k] === expected[k];
  });
}
const sha = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const note = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 4096 && !!v.trim();

function implementation(
  q: Queue,
  job: Job,
  lineage: string,
  publication?: { attempt: number; session: string },
) {
  const { issue, attempt } = job;
  const observation = q.roles.observations(job).find((p) =>
    p.role === "implement"
  );
  const decision = q.roles.latestQuestion(issue);
  const session = publication ??
    q.sessions().find((s) => s.issue === issue && s.role === "implement");
  check(
    observation?.outcome === "changed" && sha(observation.sha) &&
      session?.attempt === attempt && session.session === observation.session &&
      (!decision || decision.decision) &&
      observation.decisionId === (decision?.decision?.id ?? null) &&
      q.caseRecord(job, "baseline")?.reproduced === true,
  );
  const origin = Object.freeze({
    lineage,
    source: key(job),
    sha: observation.sha,
    author: observation.actor,
    decisionId: observation.decisionId,
  });
  return { origin, session: observation.session };
}

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return "sha256:" + new Uint8Array(hash).toHex();
}

// The separate Checkpoints DB authenticates this whole immutable envelope by
// its queue reference. The inner digest also binds the manager's byte stream.
function encode(change: Change, plan: Plan, bytes: Uint8Array) {
  const header = new TextEncoder().encode(JSON.stringify({ change, plan }));
  const packed = new Uint8Array(4 + header.length + bytes.length);
  new DataView(packed.buffer).setUint32(0, header.length);
  packed.set(header, 4);
  packed.set(bytes, 4 + header.length);
  return packed;
}
function decode(packed: Uint8Array<ArrayBuffer>, maxBytes: number) {
  const offset =
    new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
      .getUint32(0) + 4;
  check(offset < packed.length && packed.length - offset <= maxBytes);
  const { change, plan } = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      packed.subarray(4, offset),
    ),
  ) as { change: Change; plan: Plan };
  return { change, plan, bytes: packed.subarray(offset) };
}

// Verify both the source of the selected change and its inner byte stream.
// This is not permission to install. That requires current independent review.
export async function checkedChange(
  packed: Uint8Array<ArrayBuffer>,
  maxBytes: number,
  origin: Origin,
) {
  const decoded = decode(packed, maxBytes);
  const { change, plan, bytes } = decoded;
  check(
    matches(origin, change) && sha(change.sha) && sha(change.base) &&
      Number.isSafeInteger(change.author) && change.author > 0 &&
      (change.decisionId === null ||
        (Number.isSafeInteger(change.decisionId) && change.decisionId > 0)) &&
      Number.isSafeInteger(plan.approval) && plan.approval > 0 &&
      note(plan.next) && note(plan.condition) &&
      change.digest === await digest(bytes),
  );
  return decoded;
}

// The role driver supplies its own monotonic lifetime and quota check. Recheck
// the queue and the manager before any mutation after an asynchronous read.
export function workspaceHandoff(
  q: Queue,
  job: Job,
  config: WorkspaceHandoff,
  signal: AbortSignal,
  guard: () => void,
) {
  const { issue, attempt } = job;
  const { store, lineage, maxBytes } = config;
  const generation = key(job);
  let source: NonNullable<ReturnType<Queue["latestChange"]>> | undefined;
  const revision = q.revision(issue), mode = q.modeRevision();
  function current() {
    signal.throwIfAborted();
    guard();
    if (source) {
      const latest = q.latestChange(issue);
      check(
        latest && matches(source, latest) &&
          q.managedWorkspace(
            { issue, attempt: source.attempt },
            lineage,
            "exited",
          ),
      );
    }
    check(
      validGeneration(generation) && /^[a-f0-9-]{36}$/.test(lineage) &&
        Number.isSafeInteger(maxBytes) && maxBytes > 0 &&
        config.lineage === lineage && config.store === store &&
        config.maxBytes === maxBytes &&
        q.managedWorkspace(job, lineage, "active") &&
        q.roles.active(job) && q.mode() === "running" &&
        q.modeRevision() === mode && q.revision(issue) === revision &&
        q.get(issue)?.checkpoint === job.checkpoint &&
        q.get(issue)?.sha === job.sha,
    );
  }
  async function approve(change: Change, destination: string | null) {
    const request: Readonly<Review> = Object.freeze({
      ...change,
      destination,
      nonce: crypto.randomUUID(),
    });
    current();
    const result = await config.review(request, signal);
    current();
    check(
      matches(request, result) && result.approved === true &&
        (destination === null || result.eligible === true) &&
        Number.isSafeInteger(result.approval) && result.approval > 0 &&
        note(result.next) && note(result.condition) &&
        Number.isSafeInteger(result.validUntil) &&
        result.validUntil > Date.now(),
    );
    const { approval, next, condition, validUntil } = result;
    return { plan: { approval, next, condition }, validUntil };
  }
  return {
    async save() {
      current();
      const { origin, session } = implementation(q, job, lineage);
      const capture = await config.capture(origin, signal);
      current();
      check(
        matches(origin, capture) && sha(capture.base) &&
          capture.bytes instanceof Uint8Array && capture.bytes.length > 0 &&
          capture.bytes.length <= maxBytes,
      );
      const bytes = new Uint8Array(capture.bytes);
      const change = {
        ...origin,
        base: capture.base,
        digest: await digest(bytes),
      };
      const { plan, validUntil } = await approve(change, null);
      return await store.save(
        q,
        job,
        "implement",
        session,
        encode(change, plan, bytes),
        () => {
          current();
          check(Date.now() < validUntil);
        },
      );
    },
    async restore() {
      current();
      const session = q.sessions().find((s) =>
        s.issue === issue && s.role === "implement"
      );
      if (!session) {
        check(
          q.latestChange(issue) === undefined && !job.sha &&
            !job.checkpoint?.startsWith("checkpoint/"),
        );
        return null;
      }
      check(
        session.ref === job.checkpoint && typeof session.attempt === "number" &&
          session.attempt < attempt,
      );
      const published = q.latestChange(issue);
      check(
        published && published.ref === session.ref &&
          (published.attempt === session.attempt
            ? published.session === session.session
            : published.attempt < session.attempt &&
              q.managedWorkspace(
                { issue, attempt: session.attempt },
                lineage,
                "exited",
              )),
      );
      const prior = { ...job, attempt: published.attempt };
      source = published;
      current();
      const { origin } = implementation(q, prior, lineage, published);
      const saved = await store.restore(q, job, "implement");
      current();
      const { change, plan, bytes } = await checkedChange(
        saved,
        maxBytes,
        origin,
      );
      check(
        job.sha === change.sha ||
          (!job.sha && !q.caseRecord(prior, "proposal")),
      );
      const target = Object.freeze({ lineage, generation, base: change.base });
      const before = await approve(change, generation);
      check(matches(before.plan, plan));
      const installation = Object.freeze({
        ...target,
        source: change.source,
        sha: change.sha,
        digest: change.digest,
        approval: before.plan.approval,
      });
      let state = await config.inspect(target, signal);
      current();
      check(matches(target, state) && Date.now() < before.validUntil);
      if (state.state === "clean") {
        try {
          await config.install(installation, bytes.slice(), signal);
        } catch {
          // A missing receipt authorizes only independent reconciliation.
        }
        current();
        state = await config.inspect(target, signal);
        current();
      }
      check(state.state === "restored" && matches(installation, state));
      const latest = await approve(change, generation);
      check(matches(latest.plan, before.plan));
      return {
        sha: change.sha,
        base: change.base,
        next: latest.plan.next,
        condition: latest.plan.condition,
      };
    },
  };
}
