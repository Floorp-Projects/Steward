import { prepareMeasuredOwnership } from "../discord_ownership.ts";
import {
  reviewCandidateContent,
  reviewTransferContent,
} from "../discord_measurement_review.ts";
import type { MeasurementSource } from "../discord_measure_inventory.ts";
import { measureInventory } from "../discord_measure_inventory.ts";
import { initializeReceiver } from "../receiver_store.ts";
import { inspectDiscord } from "../discord_snapshot.ts";
import { snapshotDigest } from "../snapshot.ts";
import fixture from "../legacy.synthetic.json" with { type: "json" };

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected migration candidate");
}

function content(
  mismatch: boolean,
  side: "candidate" | "legacy" = "candidate",
): MeasurementSource {
  return {
    timeoutMs: 5000,
    maxBytes: 4096,
    open: (ref) => {
      const changed = mismatch && ref.role === side &&
        ref.id === (side === "legacy" ? "reply-2" : "report-1");
      const bytes = new TextEncoder().encode(
        "synthetic-content-" + ref.id + (changed ? "X" : "Y"),
      );
      return Promise.resolve({
        ...ref,
        size: bytes.length,
        stream: new Blob([bytes]).stream(),
      });
    },
  };
}
export async function exerciseMigrationProcess() {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  try {
    const output = dir + "/out";
    Deno.mkdirSync(output);
    const queue = dir + "/queue",
      source = dir + "/original",
      legacy = dir + "/legacy",
      candidate = dir + "/candidate";
    initializeReceiver(queue, 7);
    const other = dir + "/other";
    initializeReceiver(other, 8);
    Deno.writeTextFileSync(source, JSON.stringify(fixture.legacy));
    const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
    const baseline = copy(source), initial = copy(queue);
    const run = async (short: boolean, measured = false, mismatch = false) => {
      for (
        const [path, inventory] of [[legacy, fixture.legacy], [
          candidate,
          fixture.candidate,
        ]] as const
      ) {
        const threads = inventory.threads.filter((t) =>
          !short || t.replies.length
        );
        Deno.writeTextFileSync(path, JSON.stringify({ ...inventory, threads }));
      }
      const inputs = [initial, baseline, copy(legacy), copy(candidate)];
      const readings = [];
      if (measured) {
        for (
          const [index, role] of (["source", "legacy", "candidate"] as const)
            .entries()
        ) {
          const record = await measureInventory(
            inputs[index + 1],
            role,
            content(mismatch),
            new AbortController().signal,
          );
          check(record);
          const path = dir + "/measurement-" + role;
          Deno.writeTextFileSync(path, JSON.stringify(record));
          readings.push(copy(path));
        }
      }
      const result = await new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=" + dir,
          "--allow-write=" + output,
          "discord_migration.ts",
          ...inputs.flatMap((c) => [c.path, c.digest]),
          output,
          ...readings.flatMap((c) => [c.path, c.digest]),
        ],
        stdin: "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).output();
      for (const c of [...inputs, ...readings]) {
        check(snapshotDigest(c.path) === c.digest);
      }
      const text = new TextDecoder().decode(result.stdout);
      const err = new TextDecoder().decode(result.stderr);
      for (
        const marker of [
          dir,
          "bot-1",
          "thread-1",
          "reply-1",
          "synthetic-content-",
        ]
      ) {
        check(!text.includes(marker) && !err.includes(marker));
      }
      if (short || mismatch) {
        check(
          result.code === 1 && !text && err.includes("Keep delivery stopped"),
        );
        return;
      }
      check(result.success);
      const report = JSON.parse(text);
      check(
        /^migration-[a-f0-9-]+\.sqlite$/.test(report.file) &&
          report.releaseAllowed === false,
      );
      check(report.measurementsCompared === measured);
      const saved = copy(output + "/" + report.file);
      check(saved.digest === report.digest);
      const reviewed = await inspectDiscord(
        initial,
        saved,
        baseline,
        report.checkpoint,
      );
      check(
        reviewed?.checkpointVerified &&
          reviewed.measurementRecordPresent === measured &&
          reviewed.verifiedLegacyThreads === 2 &&
          reviewed.pendingReplies === 2 && !reviewed.steward,
      );
      return { ...saved, checkpoint: report.checkpoint as string };
    };
    await run(false, true, true);
    check([...Deno.readDirSync(output)].length === 0);
    const measured = await run(false, true);
    check(measured);
    await run(true);
    const saved = await run(false);
    check(
      saved && snapshotDigest(saved.path) === saved.digest &&
        snapshotDigest(measured.path) === measured.digest &&
        Array.from(Deno.readDirSync(output)).length === 2,
    );
    const proof = [
      baseline,
      copy(legacy),
      copy(candidate),
      ...["source", "legacy", "candidate"].map((role) =>
        copy(dir + "/measurement-" + role)
      ),
    ];
    const set = (i: number) => ({
      source: proof[i],
      legacy: proof[i + 1],
      candidate: proof[i + 2],
    });
    let current = measured;
    const verifyTransfer = (changed: boolean) =>
      reviewTransferContent(
        initial,
        current,
        current.checkpoint,
        set(0),
        set(3),
        {
          source: content(false),
          legacy: content(changed, "legacy"),
          candidate: content(false),
        },
        new AbortController().signal,
      );
    for (
      const [index, from] of (["legacy", "steward", "legacy"] as const)
        .entries()
    ) {
      if (from === "steward") check(!await verifyTransfer(true));
      const matched = await verifyTransfer(false);
      check(
        matched?.transferContentVerified && matched.releaseAllowed === false &&
          matched.replies === 3,
      );
      const nextDir = dir + "/from-" + index;
      const progress: string[] = [];
      if (index > 0) {
        for (
          const [name, data] of [["export", fixture.legacy], [
            "review",
            fixture.candidate,
          ]] as const
        ) {
          const inventory = structuredClone(data);
          const row = inventory.threads.find((t) => t.replies.length)!;
          if (index === 2) {
            row.replies[1].state = "handled";
            row.requests.find((r) => r.state === "pending")!.state = "done";
          }
          const path = dir + "/progress-" + index + "-" + name;
          Deno.writeTextFileSync(
            path,
            JSON.stringify({
              checkpoint: current.checkpoint,
              inventory,
              ...(from === "steward" ? { owner: from } : {}),
            }),
          );
          progress.push(path, snapshotDigest(path));
        }
      }
      Deno.mkdirSync(nextDir);
      const transfer = (input: typeof initial) =>
        new Deno.Command("deno", {
          args: [
            "run",
            "--cached-only",
            "--no-prompt",
            "--deny-net",
            "--allow-read=" + dir,
            "--allow-write=" + nextDir,
            "discord_ownership.ts",
            input.path,
            input.digest,
            current.path,
            current.digest,
            nextDir,
            source,
            baseline.digest,
            current.checkpoint,
            from,
            ...progress,
          ],
          clearEnv: true,
          env: { DENO_NO_UPDATE_CHECK: "1" },
          stdin: "null",
        }).output();
      const rejected = await transfer(copy(other));
      check(
        rejected.code === 1 && !rejected.stdout.length &&
          !Array.from(Deno.readDirSync(nextDir)).length,
      );
      const result = await transfer(initial);
      check(result.success && snapshotDigest(current.path) === current.digest);
      const report = JSON.parse(new TextDecoder().decode(result.stdout));
      check(
        /^ownership-[a-f0-9-]+\.sqlite$/.test(report.file) &&
          report.transferred === 2 && report.releaseAllowed === false &&
          report.legacyProgressCompared === (index === 2) &&
          report.rollbackProgressCompared === (index === 1) &&
          report.completedOnLegacy === (index === 2 ? 2 : 0),
      );
      check(report.transferContentVerified === false);
      if (index > 0) {
        const detached = dir + "/measured-" + index;
        Deno.mkdirSync(detached);
        const checked = await prepareMeasuredOwnership(
          initial,
          current,
          detached,
          current.checkpoint,
          from,
          {
            exported: { path: progress[0], digest: progress[1] },
            reviewed: { path: progress[2], digest: progress[3] },
          },
          {
            inventories: set(0),
            records: set(3),
            sources: {
              source: content(false),
              legacy: content(false),
              candidate: content(false),
            },
            signal: new AbortController().signal,
          },
        );
        check(
          checked?.transferContentVerified &&
            checked.checkpoint === report.checkpoint &&
            checked.completedOnLegacy === report.completedOnLegacy &&
            checked.pendingReplies === report.pendingReplies &&
            checked.pendingRequests === report.pendingRequests &&
            checked.releaseAllowed === false,
        );
      }
      current = {
        ...copy(nextDir + "/" + report.file),
        checkpoint: report.checkpoint,
      };
      const verified = await inspectDiscord(
        initial,
        current,
        baseline,
        current.checkpoint,
      );
      check(
        current.digest === report.digest && verified?.checkpointVerified &&
          verified.measurementRecordPresent &&
          verified.steward === (from === "legacy" ? 2 : 0) &&
          verified.pendingReplies === (index === 2 ? 1 : 2) &&
          verified.pendingRequests === (index === 2 ? 0 : 1),
      );
    }
    check(!await verifyTransfer(true));
    check((await verifyTransfer(false))?.transferContentVerified);
    // Re-read the initial six inputs after ownership has changed three times.
    const review = await new Deno.Command("deno", {
      args: [
        "run",
        "--cached-only",
        "--no-prompt",
        "--deny-net",
        "--allow-read=" + dir,
        "discord_measurement_review.ts",
        initial.path,
        initial.digest,
        current.path,
        current.digest,
        current.checkpoint,
        ...proof.flatMap((c) => [c.path, c.digest]),
      ],
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
      stdin: "null",
    }).output();
    check(review.success);
    const checkContent = (mismatch: boolean) =>
      reviewCandidateContent(
        initial,
        current,
        current.checkpoint,
        set(0),
        set(3),
        content(mismatch),
        new AbortController().signal,
      );
    check(!await checkContent(true));
    const confirmed = await checkContent(false);
    check(
      confirmed?.candidateContentVerified && confirmed.releaseAllowed === false,
    );
    const verified = JSON.parse(new TextDecoder().decode(review.stdout));
    check(
      verified.initialMeasurementsVerified && verified.reports === 2 &&
        verified.requests === 2 && verified.replies === 3 &&
        verified.releaseAllowed === false,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}
