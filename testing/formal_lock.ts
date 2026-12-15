import { DatabaseSync } from "node:sqlite";
import { Queue } from "../queue.ts";
import { opened, sample } from "../demo.ts";
import { eq } from "./signed_case.ts";

// Hold the SQLite writer in a separate process. The blocked event loop
// cannot run a timeout callback before Queue enters its transaction.
function copy(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid lock fixture");
  return ".test/formal-lock-" + id + ".sqlite";
}
if (import.meta.main) {
  const db = new DatabaseSync(copy(Deno.args[0]));
  try {
    db.exec("BEGIN IMMEDIATE");
    await Deno.stdout.write(Uint8Array.of(1));
    await new Promise((resolve) => setTimeout(resolve, 450));
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}
async function delayed(write: () => void, id: string) {
  const child = new Deno.Command("deno", {
    args: [
      "run",
      "--cached-only",
      "--no-prompt",
      "--deny-net",
      "--allow-read=./.test",
      "--allow-write=./.test",
      "testing/formal_lock.ts",
      id,
    ],
    clearEnv: true,
    env: { DENO_NO_UPDATE_CHECK: "1" },
    stdin: "null",
    stdout: "piped",
  }).spawn();
  const reader = child.stdout.getReader();
  try {
    eq((await reader.read()).value?.[0], 1);
    const start = performance.now();
    write();
    eq(performance.now() - start >= 100, true);
  } finally {
    reader.releaseLock();
    eq((await child.status).success, true);
    await child.stdout.cancel();
  }
}
export async function exerciseFormalLock() {
  const id = crypto.randomUUID(), path = copy(id);
  const q = new Queue(path);
  try {
    q.receive(opened(102));
    const planning = q.claim()!;
    q.release(planning, "synthetic", { stage: "qa", sha: sample.sha });
    const guard = () => ({
      revision: q.revision(102),
      modeRevision: q.modeRevision(),
      validUntil: Date.now() + 100,
    });
    const prior = { runId: 2, attempt: 1 };
    const plan = {
      sha: sample.sha,
      enabled: true,
      runId: 1,
      attempt: 1,
      version: "fixture",
      build: "fixture",
      cases: [],
      excluded: {},
      required: ["build"],
      checkRuns: { build: prior },
    };
    const before = q.revision(102);
    await delayed(
      () => eq(q.expect(102, sample.sha, "1/1", plan, guard()), false),
      id,
    );
    eq(q.revision(102), before);
    eq(q.get(102)?.expected, null);
    eq(
      q.expect(102, sample.sha, "1/1", plan, {
        ...guard(),
        validUntil: Date.now() + 5000,
      }),
      true,
    );
    const updates = [{ name: "build", prior, next: { ...prior, attempt: 2 } }];
    const saved = q.revision(102);
    await delayed(
      () =>
        eq(q.advanceChecks(102, "1/1", sample.sha, updates, guard()), false),
      id,
    );
    eq(q.revision(102), saved);
    eq(q.plan(102, "1/1").checkRuns.build.attempt, 1);
    eq(
      q.advanceChecks(102, "1/1", sample.sha, updates, {
        ...guard(),
        validUntil: Date.now() + 5000,
      }),
      true,
    );
    eq(q.plan(102, "1/1").checkRuns.build.attempt, 2);
    q.receive(opened(101));
    const job = q.claim()!;
    q.release(job, "synthetic", { stage: "qa", sha: sample.sha });
    q.expect(job.issue, sample.sha, sample.run);
    const revision = q.revision(job.issue), mode = q.modeRevision();
    await delayed(() => {
      eq(
        q.result(job.issue, sample, undefined, revision, mode, {
          validUntil: Date.now() + 100,
        }),
        "ignored",
      );
    }, id);
    eq(q.revision(job.issue), revision);
    eq(q.get(job.issue)?.stage, "qa");
    eq(
      q.result(job.issue, sample, undefined, revision, mode, {
        validUntil: Date.now() + 5000,
      }),
      "review",
    );
    const review = q.revision(job.issue);
    await delayed(() => {
      eq(
        q.finish(job.issue, sample.sha, "en", undefined, {
          expiresAt: performance.now() + 100,
        }),
        false,
      );
    }, id);
    eq(q.revision(job.issue), review);
    eq(q.get(job.issue)?.stage, "review");
    eq(
      q.finish(job.issue, sample.sha, "en", undefined, {
        expiresAt: performance.now() + 5000,
      }),
      true,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
}
