import { DatabaseSync } from "node:sqlite";
import { runRoleFlow } from "../role_flow.ts";
import { snapshotDigest } from "../snapshot_digest.ts";
import { check, setup } from "./managed_change.ts";

const lost = 78;

async function interrupt(dir: string) {
  const s = setup(undefined, dir + "/queue", dir + "/changes");
  const publish = s.q.saveSession.bind(s.q);
  s.q.saveSession = (...args) => {
    // Checkpoints.save has committed the immutable object on another connection.
    if (args[1] === "implement" && args[3]?.startsWith("checkpoint/")) {
      Deno.exit(lost);
    }
    return publish(...args);
  };
  await runRoleFlow(s.q, s.worker, s.first, s.driver);
  throw Error("Publication was not reached");
}

export async function exerciseChangeCrash() {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const queue = dir + "/queue", changes = dir + "/changes";
  const run = (write: boolean, ...args: string[]) =>
    new Deno.Command("deno", {
      args: [
        "run",
        "--no-prompt",
        "--cached-only",
        "--deny-net",
        "--allow-read=" + dir,
        write ? "--allow-write=" + dir : "--deny-write",
        ...args,
      ],
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
      stdin: "null",
      signal: AbortSignal.timeout(15000),
    }).output();
  try {
    const crash = await run(true, "testing/change_crash.ts", dir);
    check(crash.code === lost);
    const queueHash = snapshotDigest(queue),
      changesHash = snapshotDigest(changes);
    const inspect = () =>
      run(
        false,
        "checkpoint_snapshot.ts",
        queue,
        queueHash,
        changes,
        snapshotDigest(changes),
      );
    for (let n = 0; n < 2; n++) {
      const held = await inspect();
      check(held.code === 2 && !held.stderr.length);
      const result = JSON.parse(new TextDecoder().decode(held.stdout));
      check(
        result.unlinked === 1 && result.published === 0 &&
          result.releaseAllowed === false && Object.keys(result).length === 5,
      );
      check(
        snapshotDigest(queue) === queueHash &&
          snapshotDigest(changes) === changesHash,
      );
    }
    const db = new DatabaseSync(changes);
    try {
      db.exec("UPDATE checkpoints SET bytes=x'00'");
    } finally {
      db.close();
    }
    const broken = await inspect();
    check(
      broken.code === 1 && !broken.stdout.length &&
        snapshotDigest(queue) === queueHash,
    );
  } finally {
    for (const entry of Deno.readDirSync(dir)) {
      if (
        entry.isFile &&
        /^(queue|changes)(-journal|-wal|-shm)?$/.test(entry.name)
      ) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
}
if (import.meta.main) {
  if (Deno.args.length === 1) await interrupt(Deno.args[0]);
  else await exerciseChangeCrash();
}
