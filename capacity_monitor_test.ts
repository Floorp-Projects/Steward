import { watchArchiveFile } from "./archive_monitor.ts";
import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { monitorServices } from "./service_monitor.ts";
import { snapshot } from "./controls.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected capacity observation");
}
Deno.test("原本の定期監視は停止中も残量低下、上限、測定失敗を区別し、復旧後もパスや数値を公開しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/q.sqlite", directory = dir + "/private-archive";
  Deno.mkdirSync(directory);
  const file = directory + "/private-file.zip";
  Deno.writeFileSync(file, new Uint8Array(90));
  let q = new Queue(path);
  const policy = {
    directory,
    maxStoredBytes: 100,
    minFreeBytes: 20,
    warnBytes: 10,
  };
  const current = () =>
    snapshot(q, { id: "operator", grants: ["view"] }).monitors?.find((r) =>
      r.key === "archive"
    );
  const run = async (measure: () => bigint, expected: string[]) => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 3000);
    const states: string[] = [];
    try {
      await monitorServices(
        q,
        { archive: { intervalMs: 5, config: { ...policy, measure } } },
        stop.signal,
        (result) => {
          states.push(result.state);
          if (states.length === expected.length) stop.abort();
        },
      );
      check(states.join() === expected.join());
      const row = current();
      check(row && row.phase === "stopped" && row.result === expected.at(-1));
      check(!JSON.stringify(row).includes("private"));
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  };
  try {
    check(current()?.phase === "unobserved");
    check(q.requestMode("emergency"));
    let calls = 0;
    await run(() => {
      calls++;
      if (calls === 1) return 50n;
      if (calls === 2) return 20n;
      throw Error("private failure");
    }, ["capacityLow", "capacityFull", "unavailable"]);
    q.close();
    q = new Queue(path);
    const prior = current();
    check(prior && prior.phase === "stopped" && prior.result === "unavailable");
    check(q.mode() === "emergency");
    Deno.writeFileSync(file, new Uint8Array(89));
    await run(() => 31n, ["capacityOk"]);
    await run(() => 30n, ["capacityLow"]);
    Deno.writeFileSync(file, new Uint8Array(100));
    await run(() => 200n, ["capacityFull"]);
    check(Deno.readFileSync(file).length === 100 && q.mode() === "emergency");
    check([...Deno.readDirSync(directory)].length === 1);
  } finally {
    q.close();
    Deno.removeSync(dir, { recursive: true });
  }
});
Deno.test("容量監視の設定不備で巡回を始めず、不正な結果の組合せを記録しない", async () => {
  const q = new Queue();
  try {
    for (const warnBytes of [-1, 0, 101, 1.5]) {
      let rejected = false;
      const stop = new AbortController();
      stop.abort();
      try {
        await monitorServices(
          q,
          {
            archive: {
              intervalMs: 10,
              config: {
                directory: ".test",
                maxStoredBytes: 100,
                minFreeBytes: 1,
                warnBytes,
              },
            },
          },
          stop.signal,
          () => {},
        );
      } catch {
        rejected = true;
      }
      check(rejected);
    }
    const cycle = q.observations.begin("worker", 30);
    let rejected = false;
    try {
      q.observations.finish(cycle, "capacityOk");
    } catch {
      rejected = true;
    }
    check(rejected);
  } finally {
    q.close();
  }
});
Deno.test("容量専用プロセスは未知のDBを作成せず、既存キューの書き込み競合後に記録を再開", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/queue.sqlite", directory = dir + "/archive";
  Deno.mkdirSync(directory);
  const config = {
    directory,
    maxStoredBytes: 20,
    minFreeBytes: 10,
    warnBytes: 5,
    measure: () => 20n,
  };
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3000);
  try {
    for (const file of [path, dir + "/empty.sqlite"]) {
      if (file !== path) Deno.writeFileSync(file, new Uint8Array());
      let rejected = false;
      try {
        await watchArchiveFile(file, config, 10, stop.signal, () => {
          throw Error("Unexpected measurement");
        });
      } catch {
        rejected = true;
      }
      check(rejected);
    }
    check(
      [...Deno.readDirSync(dir)].length === 2 &&
        Deno.statSync(dir + "/empty.sqlite").size === 0,
    );
    const q = new Queue(path), writer = new DatabaseSync(path);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const states: string[] = [];
      await watchArchiveFile(
        path,
        config,
        10,
        stop.signal,
        (state, recorded) => {
          states.push(state + "/" + recorded);
          if (states.length === 1) writer.exec("ROLLBACK");
          if (states.length === 2) stop.abort();
        },
      );
      check(states.join() === "capacityOk/false,capacityOk/true");
      const row = q.observations.report()?.find((r) => r.key === "archive");
      check(
        row?.phase === "stopped" && row.result === "capacityOk" &&
          q.history().length === 0,
      );
    } finally {
      writer.close();
      q.close();
    }
  } finally {
    clearTimeout(timer);
    stop.abort();
    Deno.removeSync(dir, { recursive: true });
  }
});
