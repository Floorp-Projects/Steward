import { Queue } from "../queue.ts";
import { inspectDiscord } from "../discord_snapshot.ts";
import { snapshotDigest } from "../snapshot.ts";
import fixture from "../legacy.synthetic.json" with { type: "json" };

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected migration candidate");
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
    new Queue(queue).close();
    Deno.writeTextFileSync(source, JSON.stringify(fixture.legacy));
    const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
    const baseline = copy(source), initial = copy(queue);
    const run = async (short: boolean) => {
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
        ],
        stdin: "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1" },
      }).output();
      for (const c of inputs) check(snapshotDigest(c.path) === c.digest);
      const text = new TextDecoder().decode(result.stdout);
      const err = new TextDecoder().decode(result.stderr);
      for (const marker of [dir, "bot-1", "thread-1", "reply-1"]) {
        check(!text.includes(marker) && !err.includes(marker));
      }
      if (short) {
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
      const saved = copy(output + "/" + report.file);
      check(saved.digest === report.digest);
      const reviewed = await inspectDiscord(
        initial,
        saved,
        baseline,
        report.checkpoint,
      );
      check(
        reviewed?.checkpointVerified && reviewed.verifiedLegacyThreads === 2 &&
          reviewed.pendingReplies === 2 && !reviewed.steward,
      );
      return saved;
    };
    const saved = await run(false);
    await run(true);
    check(
      saved && snapshotDigest(saved.path) === saved.digest &&
        Array.from(Deno.readDirSync(output)).length === 1,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}
