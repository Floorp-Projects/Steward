import { exerciseChangeCrash } from "./testing/change_crash.ts";
import {
  interruptedWorkflow,
  workflowRecovery,
} from "./testing/workflow_recovery.ts";
import { branchLost, branchRecovery } from "./testing/branch_recovery.ts";
import { exerciseArchivedTransfer } from "./testing/discord_archive_process.ts";
import { exerciseQueueMonitor } from "./testing/queue_monitor_process.ts";
import {
  exerciseDeliveryLock,
  exerciseFormalLock,
} from "./testing/formal_lock.ts";
import {
  privateRecovery,
  privateSweepRecovery,
} from "./testing/private_recovery.ts";
import { quotaInterruption, quotaRecovery } from "./testing/quota_recovery.ts";
import { openingRecovery } from "./testing/opening_recovery.ts";
import { exerciseMigrationProcess } from "./testing/migration_process.ts";
import { autoLost, automaticRecovery } from "./testing/automatic_recovery.ts";
import {
  activeIssueChild,
  editedPageChild,
  exerciseIntake,
  intakeChild,
} from "./testing/intake_recovery.ts";
import { exerciseArchiveProcess } from "./testing/archive_process.ts";
import {
  exerciseReceiver,
  receiverChild,
} from "./testing/receiver_recovery.ts";
import synthetic from "./legacy.synthetic.json" with { type: "json" };
import { earlyLost, exerciseEarly } from "./testing/early_recovery.ts";
import {
  exerciseReassessment,
  exerciseRevisit,
  exerciseSweep,
  exerciseTail,
  pageLost,
  proposalLost,
  revisitLost,
  tailLost,
  verifyReviewTargets,
} from "./testing/sweep_recovery.ts";
import { snapshotDigest } from "./snapshot.ts";
import { mergeRepair } from "./testing/outcome.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { exerciseOrphan } from "./testing/orphan_process.ts";
import { exerciseStartDeadline } from "./testing/manager_start.ts";
import { exerciseManager } from "./testing/manager_process.ts";
import { monitorVerified } from "./loop.ts";
import { Supervisor } from "./supervisor.ts";
import {
  commandLost,
  creationLost,
  exerciseCommand,
  exerciseCreation,
  exerciseReply,
  queryLost,
  receiptLost,
  replyLost,
} from "./testing/reply_recovery.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { MockServices } from "./outbox.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { control } from "./controls.ts";

// An optional process-boundary exercise. Only the child we start exits early.
// Its queue and synthetic receiver use separate, disposable SQLite databases.
const lost = 73;
const stopped = 74;
function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function paths(id: string) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw Error("Invalid exercise ID");
  const prefix = ".test/process-" + id;
  return [prefix + "-queue.sqlite", prefix + "-remote.sqlite"] as const;
}
async function child(step: string, id: string) {
  const [local, remote] = paths(id);
  if (step === "registry-lost") {
    return await workflowRecovery(local + "-registry", true, true);
  }
  if (step === "workflow-lost") {
    return await workflowRecovery(local + "-workflow", true);
  }
  if (step === "private-sweep") {
    return await privateSweepRecovery(local + "-sweep-private", true);
  }
  if (step === "private-lost") {
    return await privateRecovery(local + "-private", true);
  }
  if (step === "quota-interruption") {
    return await quotaInterruption(local + "-quota");
  }
  if (step === "quota-lost") return await quotaRecovery(local + "-quota", true);
  if (step === "unknown-lost") {
    return await openingRecovery(local + "-unknown", true, true);
  }
  if (step === "opening-lost") {
    return await openingRecovery(local + "-opening", true);
  }
  if (step === "automatic-receipt") {
    return await automaticRecovery(local + "-automatic", true);
  }
  if (step === "active-issue-close") {
    return await activeIssueChild(local + "-intake");
  }
  if (step === "intake-edited-page") {
    return await editedPageChild(local + "-intake");
  }
  if (step === "intake-committed" || step === "intake-interrupted") {
    return await intakeChild(local + "-intake", step === "intake-committed");
  }
  if (step === "receiver-compete" || step === "receiver-crash") {
    return await receiverChild(
      local + "-receiver",
      step === "receiver-compete",
    );
  }
  if (step === "branch-lost") {
    return await branchRecovery(local + "-branch", remote + "-branch", true);
  }
  if (step === "creation") {
    return await exerciseCreation(
      local + "-creation",
      remote + "-creation",
      true,
    );
  }
  if (step === "query") {
    return await exerciseCommand(
      local + "-query",
      remote + "-query",
      true,
      "view",
    );
  }
  if (step === "command") {
    return await exerciseCommand(local + "-command", remote + "-command", true);
  }
  if (step === "early") return await exerciseEarly(local + "-early", true);
  if (step === "proposal") {
    return await exerciseReassessment(local + "-proposal", true);
  }
  if (step === "sweep") return await exerciseSweep(local + "-sweep", true);
  if (step === "tail") return await exerciseTail(local + "-tail", true);
  if (step === "revisit") {
    return await exerciseRevisit(local + "-revisit", true);
  }
  if (step === "reply") {
    return await exerciseReply(local + "-discord", remote + "-discord", true);
  }
  if (step === "receipt") {
    return await exerciseReply(
      local + "-receipt",
      remote + "-receipt",
      true,
      true,
    );
  }
  if (step === "emergency") {
    const q = new Queue(local + "-live");
    try {
      // The control process has no authority to attest host retirement.
      check(
        control(q, "supervised", {
          id: "discord/fixture",
          grants: ["emergency"],
        }, {
          action: "emergency",
        }, "live-stop"),
        "Command rejected",
      );
      return;
    } finally {
      q.close();
    }
  }
  const q = new Queue(local);
  if (step === "delivery") {
    const receiver = new MockServices(remote);
    q.receive(opened(1));
    q.outbox.drain({
      lookup: () => {
        throw Error("Unexpected lookup");
      },
      apply: (key, op) => {
        receiver.apply(key, op);
        // Simulate loss of the sender after the receiver has committed.
        Deno.exit(lost);
      },
    });
  }
  if (step === "stop") {
    const host = new MockGVisor();
    const worker = new Worker(q, host);
    q.receive(opened(2));
    const job = worker.start();
    check(job?.issue === 1, "Wrong claim");
    host.confirm = false;
    check(
      control(q, worker, { id: "discord/synthetic", grants: ["emergency"] }, {
        action: "emergency",
      }, "stop-1"),
      "Stop not accepted",
    );
    check(q.stopPlan(job), "Stop not saved");
    Deno.exit(stopped);
  }
  throw Error("Child did not reach expected exit");
}
function removeExercise(path: string) {
  try {
    Deno.removeSync(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
// Use the public recovery command with write access limited to the new
// output directory, then independently recheck the resulting pair.
async function recoverCommandCopy(queue: string, inbox: string) {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const source = Deno.makeTempFileSync({ dir: ".test" });
  try {
    const digest = snapshotDigest(queue), original = snapshotDigest(inbox);
    const args = [
      "run",
      "--cached-only",
      "--deny-net",
      "--no-prompt",
      "--allow-read=./.test",
    ];
    const run = (extra: string[]) =>
      new Deno.Command("deno", {
        args: [...args, ...extra],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
        stdin: "null",
      }).output();
    const prepare = (...checkpoint: string[]) =>
      run([
        "--allow-write=" + dir,
        "discord_recovery.ts",
        queue,
        digest,
        inbox,
        original,
        dir,
        source,
        snapshotDigest(source),
        ...checkpoint,
      ]);
    Deno.writeTextFileSync(
      source,
      JSON.stringify({
        ...synthetic.legacy,
        threads: synthetic.legacy.threads.slice(1),
      }),
    );
    const missing = await prepare();
    check(
      missing.code === 1 && !missing.stdout.length &&
        !Array.from(Deno.readDirSync(dir)).length,
      "Unexpected partial recovery",
    );
    Deno.writeTextFileSync(source, JSON.stringify(synthetic.legacy));
    const anchor = snapshotDigest(source);
    const initial = await run([
      "discord_snapshot.ts",
      queue,
      digest,
      inbox,
      original,
      source,
      anchor,
    ]);
    check(initial.success, "Checkpoint unavailable");
    const point = JSON.parse(new TextDecoder().decode(initial.stdout));
    check(
      /^sha256:[0-9a-f]{64}$/.test(point.checkpoint) &&
        point.checkpointVerified === false,
      "Invalid checkpoint",
    );
    const stale = await prepare("sha256:" + "a".repeat(64));
    check(
      stale.code === 1 && !stale.stdout.length &&
        !Array.from(Deno.readDirSync(dir)).length,
      "Unexpected stale recovery",
    );
    const result = await prepare(point.checkpoint);
    check(result.success, "Recovery command failed");
    const report = JSON.parse(new TextDecoder().decode(result.stdout));
    check(
      typeof report.file === "string" &&
        /^candidate-[a-f0-9-]{36}\.sqlite$/.test(report.file) &&
        report.verifiedLegacyThreads === 2 && report.accepted === 1 &&
        report.inputCheckpointVerified === true &&
        report.candidateCheckpoint !== point.checkpoint &&
        report.denied === 0 &&
        report.releaseAllowed === false,
      "Invalid recovery report",
    );
    const copy = { path: dir + "/" + report.file, digest: report.digest };
    const inspected = await run([
      "discord_snapshot.ts",
      queue,
      digest,
      copy.path,
      copy.digest,
      source,
      anchor,
      report.candidateCheckpoint,
    ]);
    const output = new TextDecoder().decode(inspected.stdout);
    check(
      inspected.success && !/900001|thread-1|reply-2|bot-1/.test(output),
      "Unexpected inspection result",
    );
    const state = JSON.parse(output);
    check(
      state.verifiedLegacyThreads === 2 && state.releaseAllowed === false &&
        state.checkpointVerified === true &&
        snapshotDigest(source) === anchor,
      "Missing legacy coverage",
    );
    check(
      state?.inbox?.commands.verified === 1 && state.inbox.applying === 0 &&
        state.steward === 1 && snapshotDigest(inbox) === original,
      "Invalid recovered copy",
    );
  } finally {
    Deno.removeSync(source);
    for (const entry of Deno.readDirSync(dir)) {
      if (
        entry.isFile && /^candidate-[a-f0-9-]{36}\.sqlite$/.test(entry.name)
      ) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
}

// Run after the producer has closed. No network, credentials or write
// permission are available to the historical artifact inspector.
async function exerciseReceiptCopy(path: string) {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const source = Deno.makeTempFileSync({ dir: ".test" });
  try {
    Deno.writeTextFileSync(source, JSON.stringify(synthetic.legacy));
    const queue = { path, digest: snapshotDigest(path) };
    const inventory = { path: source, digest: snapshotDigest(source) };
    const state = await inspectDiscord(queue, queue, inventory);
    check(
      state?.checkpoint && state.unapplied === 1 && state.confirmed === 2,
      "Lost receipt boundary",
    );
    const run = await new Deno.Command("deno", {
      args: [
        "run",
        "--cached-only",
        "--no-prompt",
        "--deny-net",
        "--allow-read=./.test",
        "--allow-write=" + dir,
        "discord_receipt_recovery.ts",
        path,
        queue.digest,
        path,
        queue.digest,
        dir,
        source,
        inventory.digest,
        state.checkpoint,
      ],
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
      stdin: "null",
    }).output();
    check(run.success, "Receipt candidate failed");
    const result = JSON.parse(new TextDecoder().decode(run.stdout));
    check(
      /^receipts-[0-9a-f-]{36}\.sqlite$/.test(result.file) &&
        result.receipts === 1 && result.combined === true &&
        result.releaseAllowed === false,
      "Unexpected receipt candidate",
    );
    const copy = { path: dir + "/" + result.file, digest: result.digest };
    const after = await inspectDiscord(
      copy,
      copy,
      inventory,
      result.candidateCheckpoint,
    );
    check(
      after?.checkpointVerified && after.confirmed === 2 &&
        after.unapplied === 0 && after.inbox?.reserved === 1,
      "Unverified receipt copy",
    );
    const q = new Queue(copy.path);
    try {
      let attempts = 0;
      await q.outbox.drainRoutes(
        () => {
          attempts++;
          return undefined;
        },
        false,
        "discord",
      );
      check(
        !attempts && !q.outbox.pending("discord").length,
        "Receipt replayed after restart",
      );
    } finally {
      q.close();
    }
    check(snapshotDigest(path) === queue.digest, "Original queue changed");
    console.log(
      "Discord receipt recovery OK: child exit after confirmation, offline candidate, no replay",
    );
  } finally {
    removeExercise(source);
    for (const f of Deno.readDirSync(dir)) {
      if (f.isFile) Deno.removeSync(dir + "/" + f.name);
    }
    Deno.removeSync(dir);
  }
}
async function exerciseArchiveInspection() {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const input = dir + "/incoming", output = dir + "/stored";
  Deno.mkdirSync(input);
  Deno.mkdirSync(output);
  const path = dir + "/queue.sqlite", archive = output + "/9.zip";
  try {
    const q = new Queue(path);
    let event: string;
    try {
      q.receive(opened(91));
      await mergeRepair(q, 91, "2026-01-01T00:00:00Z");
      const file = {
        digest:
          "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        size: 3,
      };
      check(
        q.bindArtifactOrigins(
          {
            repositoryId: 1,
            headRepositoryId: 2,
            workflowId: 3,
            sha: "a".repeat(39) + "1",
          },
          { runId: 1001, attempt: 1 },
          new Map([[8, file], [9, file]]),
        ),
        "Origin mismatch",
      );
      event = String(q.history().find((r) => r.event === "result")!.id);
    } finally {
      q.close();
    }
    const digest = snapshotDigest(path);
    const run = (all = false) =>
      new Deno.Command("deno", {
        args: [
          "run",
          "--no-prompt",
          "--cached-only",
          "--deny-net",
          "--allow-read=" + dir,
          "artifact_snapshot.ts",
          path,
          digest,
          ...(all ? ["--all"] : ["91", event]),
          output,
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
        stdin: "null",
      }).output();
    const collect = (...args: string[]) =>
      new Deno.Command("deno", {
        args: [
          "run",
          "--no-prompt",
          "--cached-only",
          "--deny-net",
          "--allow-read=" + dir,
          "--allow-write=" + output,
          ...args,
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
        stdin: "null",
      }).output();
    const crash = await collect(
      "testing/artifact_crash.ts",
      path,
      digest,
      output,
    );
    check(
      crash.code === 79 &&
        Deno.statSync(output + "/.steward-import.part").size === 1,
      "Unexpected archive crash point",
    );
    check((await run()).code === 1, "Accepted partial archive");
    Deno.writeTextFileSync(input + "/9.zip", "abc");
    const args = [
      "artifact_import.ts",
      path,
      digest,
      "1",
      "1001",
      "1",
      "6",
      input,
      output,
    ];
    const sys = "--allow-sys=statfs";
    for (
      const argsWithLimits of [[...args, "6", "0"], [sys, ...args, "5", "0"]]
    ) {
      const held = await collect(...argsWithLimits);
      const status = JSON.parse(new TextDecoder().decode(held.stdout));
      check(
        held.code === 1 && status.capacityHeld === 1 && status.existing === 1 &&
          status.stored === 0,
        "Unexpected capacity result",
      );
    }
    // Network is denied in this subprocess. Keep the pre-crash original,
    // never report missing bytes as stored, and allow offline repair.
    const mirror = [
      sys,
      "artifact_mirror.ts",
      path,
      digest,
      "1",
      "1001",
      "1",
      "6",
      "https://qa.example.invalid",
      output,
      "6",
      "1",
      "3000",
    ];
    const offlineMirror = await collect(...mirror);
    const missing = JSON.parse(new TextDecoder().decode(offlineMirror.stdout));
    check(
      offlineMirror.code === 1 && missing.existing === 1 &&
        missing.unavailable === 1 && !missing.stored && !missing.capacityHeld &&
        !missing.releaseAllowed,
      "Unexpected mirror outage state",
    );
    const retry = await collect(sys, ...args, "6", "1");
    check(retry.code === 0, "Archive retry failed");
    const restart = await collect(...mirror);
    const restored = JSON.parse(new TextDecoder().decode(restart.stdout));
    check(
      restart.code === 0 && restored.existing === 2 && !restored.stored &&
        !restored.releaseAllowed,
      "Mirror retry required network after repair",
    );
    for (const [limit, expected] of [["6", 2], ["7", 0]] as const) {
      const report = await new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--deny-net",
          "--no-prompt",
          sys,
          "--allow-read=" + output,
          "artifact_capacity.ts",
          output,
          limit,
          "1",
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
        stdin: "null",
      }).output();
      const state = JSON.parse(new TextDecoder().decode(report.stdout));
      check(
        report.code === expected && state.storedBytes === 6 &&
          state.files === 2 && state.remainingBytes === Number(limit) - 6,
        "Unexpected read-only archive capacity",
      );
    }
    const counts = JSON.parse(new TextDecoder().decode(retry.stdout));
    check(
      counts.existing === 1 && counts.stored === 1 && !counts.releaseAllowed &&
        Deno.readTextFileSync(output + "/8.zip") === "abc",
      "Archive retry lost prior file",
    );
    const batch = await run(true);
    check(
      batch.code === 0 &&
        JSON.parse(new TextDecoder().decode(batch.stdout)).decisions === 1,
      "Archive batch failed",
    );
    const ok = await run();
    check(ok.code === 0, "Historical archive unavailable");
    const summary = JSON.parse(new TextDecoder().decode(ok.stdout));
    check(
      summary.releaseAllowed === false && summary.source === "local-history" &&
        summary.files === 1 && summary.originFiles === 1 &&
        summary.measuredCases === 1,
      "Unexpected archive summary",
    );
    Deno.writeTextFileSync(archive, "abd");
    const denied = await run();
    const broken = await run(true);
    check(
      broken.code === 1 && !broken.stdout.length,
      "Batch accepted changed archive",
    );
    check(
      denied.code === 1 && !denied.stdout.length &&
        new TextDecoder().decode(denied.stderr).trim() ===
          "Historical artifacts unverified.",
      "Changed archive accepted or data disclosed",
    );
    check(snapshotDigest(path) === digest, "History modified");
  } finally {
    removeExercise(archive);
    removeExercise(input + "/9.zip");
    removeExercise(output + "/8.zip");
    removeExercise(output + "/.steward-import.lock");
    removeExercise(output + "/.steward-import.part");
    removeExercise(input);
    removeExercise(output);
    removeExercise(path);
    removeExercise(dir);
  }
}

async function exercise() {
  Deno.mkdirSync(".test", { recursive: true });
  await exerciseDeliveryLock();
  console.log(
    "Separate SQLite writer OK: Discord and Jira claims expired before commit, emergency round trip during Discord lock, fresh approvals succeeded",
  );
  await exerciseFormalLock();
  console.log(
    "Separate SQLite writer OK: expired QA schedule, CI rerun, result and merge checks, superseded QA and completion sweeps, contract revoked before claim",
  );
  await exerciseMigrationProcess();
  await exerciseArchivedTransfer();
  console.log(
    "Discord migration OK: read-only inputs, first import, ownership round trip, restart, archived bytes rechecked, common omission refused",
  );
  await exerciseArchiveInspection();
  await exerciseChangeCrash();
  console.log(
    "Change recovery OK: exit after storage, repeated read-only hold, corrupted unlinked object refused",
  );
  await exerciseQueueMonitor();
  console.log(
    "Queue monitor OK: emergency suspension, interrupted aging cursor, restart without duplicate reservations",
  );
  await exerciseArchiveProcess();
  console.log(
    "Artifact recovery OK: separate capacity monitor restart, capacity hold, read-only usage, interrupted import, retry, read-only match and replacement rejection",
  );
  const id = crypto.randomUUID();
  const [local, remote] = paths(id);
  const run = async (step: string, code: number) => {
    const result = await new Deno.Command("deno", {
      args: [
        "run",
        "--no-prompt",
        "--cached-only",
        "--deny-net",
        "--allow-read=./.test",
        "--allow-write=./.test",
        "recovery_smoke.ts",
        step,
        id,
      ],
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
      stdin: "null",
    }).output();
    const location = new TextDecoder().decode(result.stderr).match(
      /\b[\w-]+\.ts:\d+:\d+/g,
    )?.slice(0, 3).join(", ");
    check(
      result.code === code,
      "Unexpected child exit for " + step + ": " + result.code +
        (location ? " at " + location : ""),
    );
  };
  try {
    await exerciseIntake(local + "-intake", run);
    await run("private-sweep", 92);
    await privateSweepRecovery(local + "-sweep-private", false);
    await run("private-lost", 91);
    await privateRecovery(local + "-private", false);
    await run("quota-lost", 90);
    await quotaRecovery(local + "-quota", false);
    await quotaInterruption(local + "-quota", run);
    console.log(
      "Quota recovery OK: provider failure followed by same-time recovery in a child cannot revive an older grant",
    );
    await run("opening-lost", 89);
    await openingRecovery(local + "-opening", false);
    await run("unknown-lost", 89);
    await openingRecovery(local + "-unknown", false, true);
    console.log(
      "Opening recovery OK: registered receiver, unknown classification recovered by lookup, manual review only",
    );
    await run("automatic-receipt", autoLost);
    await automaticRecovery(local + "-automatic", false);
    await exerciseReceiver(local + "-receiver", run);
    await run("workflow-lost", interruptedWorkflow);
    await workflowRecovery(local + "-workflow", false);
    await run("registry-lost", interruptedWorkflow);
    await workflowRecovery(local + "-registry", false);
    console.log(
      "Workflow recovery OK: failed reruns survived partial Actions response and exit between registry pages, older and conflicting successes refused, fresh attempt accepted",
    );
    await run("branch-lost", branchLost);
    await branchRecovery(local + "-branch", remote + "-branch", false);
    console.log(
      "Branch recovery OK: one remote commit, child exit, independent lookup, no replay",
    );
    await run("creation", creationLost);
    const inspectCreation = () => {
      const path = local + "-creation",
        copy = { path, digest: snapshotDigest(path) };
      return inspectDiscord(copy, copy);
    };
    check(
      (await inspectCreation())?.creations.pending === 1,
      "Missing pending creation",
    );
    await exerciseCreation(local + "-creation", remote + "-creation", false);
    check(
      (await inspectCreation())?.creations.confirmed === 1,
      "Missing confirmed thread",
    );
    await run("query", queryLost);
    await exerciseCommand(local + "-query", remote + "-query", false, "view");
    await run("command", commandLost);
    await recoverCommandCopy(local + "-command", remote + "-command");
    await exerciseCommand(local + "-command", remote + "-command", false);
    await run("early", earlyLost);
    await exerciseEarly(local + "-early", false);
    await run("proposal", proposalLost);
    await verifyReviewTargets(local + "-proposal");
    await exerciseReassessment(local + "-proposal", false);
    await run("sweep", pageLost);
    await exerciseSweep(local + "-sweep", false);
    await run("tail", tailLost);
    await exerciseTail(local + "-tail", false);
    await run("revisit", revisitLost);
    await exerciseRevisit(local + "-revisit", false);
    const live = new Queue(local + "-live"), host = new MockGVisor();
    const owner = new Supervisor(live, host);
    const stop = new AbortController();
    const ready = Promise.withResolvers<void>();
    let cancelled = false, expired = false;
    const timer = setTimeout(() => {
      expired = true;
      stop.abort();
    }, 5000);
    try {
      live.receive(opened(1));
      live.receive(opened(2));
      check(owner.worker.start()?.issue === 1, "Owner did not start");
      const loop = monitorVerified(owner, {
        intervalMs: 30000,
        observationMs: 30000,
        signal: stop.signal,
        observe(signal) {
          signal.addEventListener("abort", () => cancelled = true, {
            once: true,
          });
          ready.resolve();
          return new Promise<never>(() => {});
        },
        quotaAvailable: () => true,
        request: () => Promise.reject(Error("Unexpected issue read")),
        record(state) {
          if (state === "stopped") stop.abort();
        },
      });
      try {
        await Promise.race([ready.promise, loop]);
        check(!stop.signal.aborted, "Owner not ready");
        await run("emergency", 0);
      } finally {
        await loop;
      }
      check(
        !expired && cancelled && !host.active && live.mode() === "emergency" &&
          live.get(1)?.hold === "interrupted" && live.get(2)?.attempt === 0 &&
          live.audits().at(-1)?.allowed === 1,
        "Cross-process retirement failed",
      );
    } finally {
      clearTimeout(timer);
      stop.abort();
      live.close();
    }
    await exerciseStartDeadline();
    console.log(
      "Start deadline OK: supervisor left during inventory or creation, no live grant, retirement verified after manager reopen",
    );
    await exerciseManager();
    await exerciseOrphan();
    console.log(
      "Orphan recovery OK: owner exit before stop plan, check only, lost receipt, no replay",
    );
    await run("receipt", receiptLost);
    await exerciseReceiptCopy(local + "-receipt");
    await run("reply", replyLost);
    const interruptedPath = local + "-discord";
    const interrupted = {
      path: interruptedPath,
      digest: snapshotDigest(interruptedPath),
    };
    const beforeLookup = await inspectDiscord(interrupted, interrupted);
    check(
      beforeLookup?.dispatching === 1 && beforeLookup.lookupOnly === 0 &&
        beforeLookup.unconfirmed === 1,
      "Missing interrupted dispatch",
    );
    await exerciseReply(local + "-discord", remote + "-discord", false);
    const path = local + "-discord";
    const copy = { path, digest: snapshotDigest(path) };
    const recovered = await inspectDiscord(copy, copy);
    if (
      recovered?.inbox?.reserved !== 1 || recovered.confirmed !== 2 ||
      recovered.unconfirmed !== 0 || recovered.dispatching !== 0 ||
      recovered.lookupOnly !== 0 || recovered.inbox.applying !== 0 ||
      recovered.releaseAllowed
    ) throw Error("Discord backup mismatch");
    await run("delivery", lost);
    const first = new Queue(local), receiver = new MockServices(remote);
    try {
      const pending = first.outbox.pending();
      check(
        pending.length === 3 && pending[0].uncertain,
        "Missing uncertainty",
      );
      check(receiver.effects().length === 1, "Expected one remote commit");
      let lookups = 0, writes = 0;
      await first.outbox.drainAsync({
        lookup(key, op) {
          lookups++;
          return Promise.resolve(receiver.lookup(key, op));
        },
        apply(key, op) {
          writes++;
          return Promise.resolve(receiver.apply(key, op));
        },
      });
      check(
        lookups === 1 && writes === 2 && receiver.effects().length === 3 &&
          first.outbox.pending().length === 0,
        "Duplicate or missing delivery",
      );
    } finally {
      first.close();
      receiver.close();
    }
    await run("stop", stopped);
    const q = new Queue(local);
    try {
      check(
        q.mode() === "emergency" && q.audits().at(-1)?.allowed === 1,
        "Missing emergency audit",
      );
      const host = new MockGVisor(), worker = new Worker(q, host);
      check(
        !worker.recover() && q.claim() === null,
        "Empty inventory falsely released the slot",
      );
      check(!q.requestMode("running"), "Resume without retirement");
      // A simulated independent manager now confirms retirement of that same generation.
      const id = "1/1";
      host.retire = (generation) =>
        generation === id
          ? {
            state: "retired",
            generation,
            outcome: "exited",
            resourcesDeleted: true,
            startFenced: true,
          }
          : { state: "unknown" };
      check(
        worker.recover() && q.get(1)?.hold === "interrupted",
        "Recovery not bound to claim",
      );
      check(
        q.requestMode("running") && worker.start()?.issue === 2,
        "Did not resume on next issue",
      );
      check(
        !q.requestMode("emergency", "stop-1"),
        "Duplicate command replayed",
      );
    } finally {
      q.close();
    }
  } finally {
    removeExercise(local + "-unknown-receipt");
    removeExercise(local + "-unknown");
    removeExercise(local + "-opening-receipt");
    removeExercise(local + "-sweep-private");
    removeExercise(local + "-private-receipt");
    removeExercise(local + "-private");
    removeExercise(local + "-quota");
    removeExercise(local + "-opening");
    removeExercise(local + "-intake-journal");
    removeExercise(local + "-automatic");
    removeExercise(local + "-automatic-tracking");
    removeExercise(local + "-automatic-provider");
    removeExercise(local + "-intake");
    removeExercise(local + "-receiver.receiver.sqlite");
    removeExercise(local + "-receiver");
    removeExercise(local + "-workflow");
    removeExercise(local + "-registry");
    removeExercise(local + "-branch");
    removeExercise(remote + "-branch");
    removeExercise(local + "-creation");
    removeExercise(remote + "-creation");
    removeExercise(local + "-query");
    removeExercise(remote + "-query");
    removeExercise(local + "-command");
    removeExercise(remote + "-command");
    removeExercise(local + "-proposal-reviews");
    removeExercise(local + "-early");
    removeExercise(local + "-proposal");
    removeExercise(local + "-sweep");
    removeExercise(local + "-tail");
    removeExercise(local + "-revisit");
    removeExercise(local + "-live");
    removeExercise(local + "-discord");
    removeExercise(remote + "-discord");
    removeExercise(local + "-receipt");
    removeExercise(remote + "-receipt");
    removeExercise(local);
    removeExercise(remote);
  }
  console.log(
    "Process recovery OK: private sweep resumed at interrupted lookup, private receipt without re-submission, interrupted entitlement lookup without grant restoration, private opening decision recovered by lookup only, missed active Issue closure with durable QA cancellation, automatic intake edit after remote Jira commit without replay, signed webhook loss around commit, exclusive receiver and post-crash held reconnect, early signed comment before closure, private review targets, reassessment and backlog replay after cursor loss, aging wrap with new arrivals, shifted backlog replay after process exit, manager crash after creation, during measurement, after deletion and after recording retirement, live cross-process stop during stalled observation, thread created once across process exit, interrupted status read without replay or takeover lock, Discord command across two databases with independent legacy inventory, reply and committed delivery reconciled once, emergency held until retirement",
  );
}
if (import.meta.main) {
  if (Deno.args.length === 2) await child(Deno.args[0], Deno.args[1]);
  else await exercise();
}
