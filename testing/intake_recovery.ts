import { Queue } from "../queue.ts";
import { eq, issue, signal, signedDelivery, state } from "./signed_case.ts";
import { reviewIntake } from "../review_intake.ts";
import { importBacklogPage } from "../github_scheduling.ts";
import { monitorServices } from "../service_monitor.ts";
import { MockGVisor, Worker } from "../worker.ts";

const report = {
  ...state,
  user: { id: 55, type: "User" },
  title: "synthetic-intake-report",
  body: "synthetic-intake-before",
};
const edited = { ...report, body: "synthetic-intake-after" };
const original = () => Promise.resolve(Response.json(report));
const list = () => Promise.resolve(Response.json([edited]));

export async function activeIssueChild(path: string) {
  const q = new Queue(path);
  const watchdog = setTimeout(() => Deno.exit(86), 4000);
  try {
    await monitorServices(
      q,
      {
        activeIssue: {
          intervalMs: 1000,
          config: {
            request: () =>
              Promise.resolve(Response.json({ ...edited, state: "closed" })),
          },
        },
      },
      signal,
      ({ state }) => {
        Deno.exit(state === "unconfirmed" ? 85 : 87);
      },
    );
  } finally {
    clearTimeout(watchdog);
    q.close();
  }
}

export async function editedPageChild(path: string) {
  const q = new Queue(path);
  const inspect = await reviewIntake(q, ["inspect", String(issue)], original);
  if (!inspect.ok || !("ref" in inspect)) throw Error("No review");
  eq((await reviewIntake(q, ["accept", inspect.ref], original)).ok, true);
  eq(q.claimCandidate()?.issue, issue);
  const page = await importBacklogPage(q, 1, { signal, request: list });
  eq(page.held, 1);
  Deno.exit(83);
}

// Lose the receiver at either side of SQLite commit, before the sender
// can see an HTTP response. Use the normal signed handler on both runs.
export async function intakeChild(path: string, committed: boolean) {
  const deliver = await signedDelivery();
  const q = new Queue(path);
  const watch = q.observations.receiver();
  watch.pulse();
  if (!committed) watch.response(503);
  const record = q.intakeWriter.record.bind(q.intakeWriter);
  q.intakeWriter.record = async (write) => {
    const applied = await record(() => {
      const result = write();
      eq(result, true);
      eq(q.github.get(issue)?.revision, 1);
      if (!committed) Deno.exit(80);
      return result;
    });
    eq(applied, true);
    Deno.exit(81);
  };
  await deliver(q);
  throw Error("Expected receiver interruption");
}

export async function exerciseIntake(
  path: string,
  run: (step: string, code: number) => Promise<void>,
) {
  const deliver = await signedDelivery();
  await run("intake-interrupted", 80);
  const before = new Queue(path);
  try {
    const stale = before.observations.report(Date.now() + 60001)?.find((r) =>
      r.key === "githubReceiver"
    );
    eq(stale?.phase, "overdue");
    eq(stale && "result" in stale && stale.result, "intakeErrors");
    eq(before.github.get(issue), undefined);
    eq(before.github.list(1).length, 0);
    eq(before.claim(), null);
  } finally {
    before.close();
  }
  await run("intake-committed", 81);
  const after = new Queue(path);
  let previous: string;
  try {
    const restarted = after.observations.report()?.find((r) =>
      r.key === "githubReceiver"
    );
    eq(restarted?.phase, "scheduled");
    eq(restarted && "result" in restarted && restarted.result, "intakeErrors");
    eq(after.github.get(issue)?.revision, 1);
    eq((await deliver(after)).status, 204);
    eq(after.github.list(2).length, 1);
    eq(after.github.get(issue)?.revision, 1);
    eq(after.claim(), null);
    const inspect = await reviewIntake(
      after,
      ["inspect", String(issue)],
      original,
    );
    if (!inspect.ok || !("ref" in inspect)) throw Error("No earlier review");
    previous = inspect.ref;
  } finally {
    after.close();
  }
  await run("intake-edited-page", 83);
  if (
    new TextDecoder().decode(Deno.readFileSync(path)).includes(
      "synthetic-intake-",
    )
  ) {
    throw Error("Intake text persisted");
  }
  const resumed = new Queue(path);
  const host = new MockGVisor();
  try {
    eq(resumed.claimCandidate(), null);
    eq(resumed.github.get(issue)?.revision, 2);
    eq(
      (await importBacklogPage(resumed, 1, { signal, request: list })).held,
      0,
    );
    eq((await reviewIntake(resumed, ["accept", previous], original)).ok, false);
    eq(resumed.claimCandidate(), null);
    const latest = () => Promise.resolve(Response.json(edited));
    const inspect = await reviewIntake(
      resumed,
      ["inspect", String(issue)],
      latest,
    );
    if (!inspect.ok || !("ref" in inspect)) throw Error("No new review");
    eq((await reviewIntake(resumed, ["accept", inspect.ref], latest)).ok, true);
    eq(resumed.claimCandidate()?.issue, issue);
    eq(
      (await importBacklogPage(resumed, 1, { signal, request: list })).held,
      0,
    );
    eq(resumed.claimCandidate()?.issue, issue);
    const job = new Worker(resumed, host).start()!;
    eq(job.issue, issue);
    resumed.prepareStop(job, "retained-work", {
      stage: "qa",
      sha: "a".repeat(40),
    });
    await run("active-issue-close", 85);
    eq(resumed.stopPlan(job)?.next.stage, "blocked");
    eq(resumed.stopPlan(job)?.ref, "retained-work");
  } finally {
    resumed.close();
  }
  const interrupted = new Queue(path);
  try {
    const worker = new Worker(interrupted, host);
    host.confirm = false;
    eq(worker.recover(), false);
    eq(interrupted.occupied(), true);
    host.confirm = true;
    eq(worker.recover(), true);
    eq(interrupted.get(issue)?.hold, "github-check");
    eq(interrupted.outbox.pending().some((o) => o.event === "qa"), false);
    eq(interrupted.github.get(issue)?.revision, 3);
    eq(interrupted.claimCandidate(), null);
  } finally {
    interrupted.close();
  }
}
