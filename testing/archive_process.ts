import { Queue } from "../queue.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Archive monitor process mismatch");
}

// Exercise the public program with write permission for the synthetic queue
// only. Kill just the child we launched, leaving no opportunity to call stop().
export async function exerciseArchiveProcess() {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/monitor.sqlite", directory = dir + "/archive";
  Deno.mkdirSync(directory);
  const file = directory + "/synthetic.zip";
  const q = new Queue(path);
  async function observe(expected: string[], sys = true) {
    const child = new Deno.Command("deno", {
      args: [
        "run",
        "--cached-only",
        "--no-prompt",
        "--deny-net",
        "--allow-read=" + dir,
        "--allow-write=" + path,
        ...(sys ? ["--allow-sys=statfs"] : []),
        "archive_monitor.ts",
        path,
        directory,
        "10",
        "0",
        "2",
        "100",
      ],
      stdout: "piped",
      stdin: "null",
      clearEnv: true,
      env: { DENO_NO_UPDATE_CHECK: "1" },
    }).spawn();
    let exited = false;
    const done = child.status.then(() => {
      exited = true;
    });
    const kill = () => {
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch { /* May have already exited. */ }
      }
    };
    const timer = setTimeout(kill, 7000);
    const reader = child.stdout.pipeThrough(new TextDecoderStream())
      .getReader();
    let text = "";
    try {
      for (const state of expected) {
        while (!text.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw Error("Archive monitor exited early");
          text += chunk.value;
        }
        const end = text.indexOf("\n");
        check(
          text.slice(0, end).trim() ===
            JSON.stringify({ state, recorded: true }),
        );
        text = text.slice(end + 1);
        const row = q.observations.report()?.find((r) => r.key === "archive");
        check(row && "result" in row && row.result === state);
        if (state === "capacityOk") Deno.writeTextFileSync(file, "12345678");
        if (state === "capacityLow") Deno.writeTextFileSync(file, "1234567890");
      }
    } finally {
      clearTimeout(timer);
      kill();
      await done;
      await reader.cancel();
    }
  }
  try {
    check(q.requestMode("emergency"));
    await observe(["unavailable"], false);
    await observe(["capacityOk", "capacityLow", "capacityFull"]);
    check(q.mode() === "emergency" && q.history().length === 0);
    const old = q.observations.report(Date.now() + 1000)?.find((r) =>
      r.key === "archive"
    );
    check(old && old.phase === "overdue" && old.result === "capacityFull");
    Deno.writeTextFileSync(file, "12345678");
    await observe(["capacityLow"]);
  } finally {
    q.close();
    Deno.removeSync(dir, { recursive: true });
  }
}
if (import.meta.main) await exerciseArchiveProcess();
