import { setupJira } from "./jira_fixture.ts";
import { reconcileWorkflow } from "../jira_workflow.ts";
import { DiscordDeliveryStore } from "../discord_delivery_store.ts";
import { DiscordFixture, target } from "./services.ts";
import { deliverServices } from "../service_delivery.ts";
import data from "../legacy.synthetic.json" with { type: "json" };
import { issue, start, updatedAt } from "./signed_case.ts";
import { ContractQuota } from "../contract_quota.ts";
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
    const action = Deno.args[1];
    if (action === "supersede") {
      eq(
        db.prepare("UPDATE formal_waits SET cycle=? WHERE issue=101").run(
          crypto.randomUUID(),
        ).changes,
        1,
      );
    } else if (action === "revoke") {
      db.exec(
        "UPDATE contract_observations SET available=0;UPDATE contract_reports SET outcome='exhausted'",
      );
    }
    if (action === "restart") {
      const path = copy(Deno.args[0]);
      const peer = new Queue(path + ".queue");
      try {
        const gate = new DatabaseSync(path + ".queue", { readOnly: true });
        try {
          await Deno.stdout.write(Uint8Array.of(1));
          const until = performance.now() + 5000;
          while (!gate.prepare("SELECT 1 FROM synthetic_ready").get()) {
            if (performance.now() > until) throw Error("No delivery attempt");
            await new Promise((r) => setTimeout(r, 10));
          }
        } finally {
          gate.close();
        }
        eq(peer.requestMode("emergency"), true);
        eq(peer.requestMode("running"), true);
      } finally {
        peer.close();
      }
    } else await Deno.stdout.write(Uint8Array.of(1));
    await new Promise((resolve) => setTimeout(resolve, 450));
    db.exec(
      action === "revoke" || action === "supersede" ? "COMMIT" : "ROLLBACK",
    );
  } finally {
    db.close();
  }
}
async function delayed(
  write: () => void | Promise<void>,
  id: string,
  action: "rollback" | "revoke" | "supersede" | "restart" = "rollback",
) {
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
      action,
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
    await write();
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
    // A competing writer changes only the sweep identity, not the history
    // revision, while this supervisor is waiting for BEGIN IMMEDIATE.
    const qa = q.formalWaits.begin(job.issue, mode, revision);
    await delayed(
      () => {
        eq(qa.current(), true);
        eq(
          q.result(job.issue, sample, undefined, revision, mode, {
            currentSweep: qa.current,
          }),
          "ignored",
        );
      },
      id,
      "supersede",
    );
    eq(qa.current(), false);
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
    const completion = q.formalWaits.begin(job.issue, mode, review, "review");
    await delayed(
      () => {
        eq(completion.current(), true);
        eq(
          q.finish(job.issue, sample.sha, "en", undefined, {
            currentSweep: completion.current,
          }),
          false,
        );
      },
      id,
      "supersede",
    );
    eq(completion.current(), false);
    eq(q.revision(job.issue), review);
    eq(q.get(job.issue)?.stage, "review");
    eq(
      q.finish(job.issue, sample.sha, "en", undefined, {
        expiresAt: performance.now() + 5000,
      }),
      true,
    );
    // Revocation commits in another process while the candidate waits
    // for the writer. No grant or attempt may survive that boundary.
    q.receive(opened(103));
    const signal = new AbortController().signal;
    const contractGate = new ContractQuota({
      contract: "synthetic",
      unit: "fixture",
      maxAgeMs: 10000,
      read: (nonce) =>
        Promise.resolve({
          nonce,
          contract: "synthetic",
          unit: "fixture",
          active: true,
          paidFallback: false,
          remaining: 1,
          asOf: Date.now(),
          expires: Date.now() + 10000,
        }),
    }, q.contracts);
    eq(await contractGate.refresh(signal), true);
    const candidate = q.claimCandidate()!;
    eq(candidate.issue, 103);
    await delayed(
      () => {
        eq(contractGate.validFor(q.contracts), true);
        eq(q.claim(candidate, undefined, { signal, contractGate }), null);
      },
      id,
      "revoke",
    );
    eq(q.get(103)?.attempt, 0);
    eq(q.occupied(), false);
    eq(contractGate.available(), false);
    eq(await contractGate.refresh(signal), true);
    eq(q.claim(candidate, undefined, { signal, contractGate })?.issue, 103);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
}
export async function exerciseDeliveryLock() {
  const id = crypto.randomUUID(), path = copy(id);
  const { q, ledger, state, approval, workflow, writes, run } = await setupJira(
    path,
  );
  const signal = new AbortController().signal;
  try {
    state.approval = null;
    await run();
    state.approval = approval;
    const transition = (readTimeoutMs: number) =>
      reconcileWorkflow(
        q,
        ledger,
        approval.scope,
        { ...workflow, readTimeoutMs },
        () => true,
        undefined,
        signal,
      );
    await delayed(() => transition(160), id);
    eq(state.reads, 1);
    eq(writes.length, 0);
    eq(q.jira.waiting(), 0);
    await transition(3000);
    eq(writes.length, 1);
    eq(q.jira.waiting(), 1);
  } finally {
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
  await exerciseThreadLock();
  await exerciseMessageLock();
}

// The child owns the Discord writer before the parent checks the destination.
// Only change the queue mode once the parent enters the reservation path.
async function exerciseMessageLock() {
  const id = crypto.randomUUID(), path = copy(id), queuePath = path + ".queue";
  let db = new DatabaseSync(path), q = new Queue(queuePath);
  const gate = new DatabaseSync(queuePath), remote = new DiscordFixture();
  try {
    gate.exec("CREATE TABLE synthetic_ready(id INTEGER PRIMARY KEY)");
    db.exec("PRAGMA busy_timeout=8000");
    let store = new DiscordDeliveryStore(db);
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(target.issue, "legacy", 0), true);
    q.receive(opened(target.issue));
    const mode = q.modeRevision();
    const send = () =>
      deliverServices(
        q,
        {
          discord: {
            store,
            reviewed: () => target,
            request: (r) => remote.request(r),
          },
        },
        new AbortController().signal,
        "discord",
      );
    const begin = store.begin.bind(store);
    store.begin = (...args) => {
      gate.exec("INSERT INTO synthetic_ready VALUES(1)");
      return begin(...args);
    };
    await delayed(send, id, "restart");
    eq(remote.calls.length, 2);
    eq(q.modeRevision(), mode + 2);
    eq(q.mode(), "running");
    eq(remote.posts.length, 0);
    eq(q.outbox.pending("discord")[0]?.tries, 0);
    eq(db.prepare("SELECT 1 FROM discord_posts").get(), undefined);
    gate.close();
    q.close();
    db.close();
    db = new DatabaseSync(path);
    q = new Queue(queuePath);
    store = new DiscordDeliveryStore(db);
    await send();
    await send();
    eq(remote.posts.length, 1);
    eq(q.outbox.pending("discord").length, 0);
  } finally {
    if (gate.isOpen) gate.close();
    q.close();
    db.close();
    Deno.removeSync(queuePath);
    Deno.removeSync(path);
  }
}
async function exerciseThreadLock() {
  const id = crypto.randomUUID(), path = copy(id);
  const q = new Queue(path), db = new DatabaseSync(path);
  const signal = new AbortController().signal;
  try {
    await start(q);
    db.exec("PRAGMA busy_timeout=3000");
    const registry = new DiscordDeliveryStore(db).creations;
    let posts = 0;
    const create = (timeoutMs: number) =>
      registry.provision(q, issue, {
        guarantee: "exclusive-conditional-create",
        timeoutMs,
        approved: () => ({ ...target, version: updatedAt, intakeRevision: 1 }),
        inspect: (p) =>
          Promise.resolve(
            posts
              ? { ...p, state: "created", threadId: target.threadId }
              : { ...p, state: "available" },
          ),
        createOnce: () => {
          posts++;
          return Promise.resolve();
        },
      }, signal);
    await delayed(async () => eq(await create(160), "held"), id);
    eq(posts, 0);
    eq(registry.pending(), false);
    eq(await create(3000), "ready");
    eq(posts, 1);
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
}
