import { DatabaseSync } from "node:sqlite";
import {
  capacityArgs,
  type CapacityWatch,
  capacityWatch,
} from "./artifact_capacity.ts";
import { ServiceObservations } from "./service_observations.ts";
import { repeat } from "./loop.ts";
type State = Awaited<ReturnType<ReturnType<typeof capacityWatch>>>;

// This entry point has no Queue constructor, migration, intake or delivery.
// The service manager supplies a pre-existing live database, never a backup.
export async function watchArchiveFile(
  path: string,
  config: CapacityWatch,
  intervalMs: number,
  signal: AbortSignal,
  report: (state: State, recorded: boolean) => void,
) {
  const read = capacityWatch(config, signal);
  if (!Deno.lstatSync(path).isFile) throw Error("Missing observation database");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0");
    // Check the expected application schema without running any migration.
    db.prepare(
      "SELECT service,cycle,interval_ms,started,finished,stopped,last_result,last_at FROM service_observations LIMIT 0",
    ).all();
    if (
      !db.prepare(
        "SELECT 1 FROM settings JOIN mode_revision USING(id) WHERE id=1",
      ).get()
    ) throw Error("Expected an initialized queue");
    const watch = new ServiceObservations(db, false).watch(
      "archive",
      intervalMs,
    );
    try {
      await repeat(intervalMs, signal, undefined, async () => {
        const finish = watch.start();
        let state: State;
        try {
          state = await read();
        } catch {
          state = "unavailable";
        }
        if (signal.aborted) return;
        const recorded = finish(state);
        report(state, recorded);
      });
    } finally {
      watch.stop();
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [path, directory, max, min, warn, ms] = Deno.args;
  const capacity = capacityArgs(max, min);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  Deno.addSignalListener("SIGINT", cancel);
  if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", cancel);
  try {
    if (
      Deno.args.length !== 6 || !capacity ||
      ![warn, ms].every((v) => /^[1-9][0-9]*$/.test(v))
    ) throw Error("Invalid schedule");
    let previous: string | undefined;
    await watchArchiveFile(
      path,
      { directory, ...capacity, warnBytes: Number(warn) },
      Number(ms),
      stop.signal,
      (state, recorded) => {
        const line = JSON.stringify({ state, recorded });
        if (line !== previous) console.log(line);
        previous = line;
      },
    );
  } catch {
    console.error("Archive monitor unavailable.");
    Deno.exitCode = 1;
  } finally {
    Deno.removeSignalListener("SIGINT", cancel);
    if (Deno.build.os !== "windows") {
      Deno.removeSignalListener("SIGTERM", cancel);
    }
  }
}
