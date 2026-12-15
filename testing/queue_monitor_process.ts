import { initializeReceiver, openReceiver } from "../receiver_store.ts";
import { DatabaseSync } from "node:sqlite";
import { opened } from "../demo.ts";
import { interruptMonitor } from "./monitor_child.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected queue monitor result");
}
export async function exerciseQueueMonitor() {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" }),
    path = dir + "/steward.sqlite";
  initializeReceiver(path, 17);
  const q = openReceiver(path, 17);
  const observe = (service: "backlog" | "aging", state: string) =>
    interruptMonitor(
      [
        "run",
        "--cached-only",
        "--no-prompt",
        "--deny-net",
        "--allow-read=" + path,
        "--allow-write=" + path,
        "--allow-env=STEWARD_INSTALLATION_ID",
        "queue_monitor.ts",
        service,
        path,
        "60000",
        ...(service === "aging" ? ["600", "1"] : []),
      ],
      [state],
      (expected, line) => {
        check(line === JSON.stringify({ state: expected }));
        const row = q.observations.report()?.find((r) => r.key === service);
        check(
          row && "result" in row &&
            row.result === (expected === "waiting" ? "suspended" : expected),
        );
      },
      { STEWARD_INSTALLATION_ID: "17" },
    );
  try {
    const updatedAt = "2026-12-10T12:00:00Z";
    check(
      q.github.observe({
        issue: 42,
        action: "opened",
        delivery: "fixture",
        state: "open",
        assigned: false,
        updatedAt,
      }),
    );
    for (const id of ["18", "17", "17"]) {
      const result = await new Deno.Command("deno", {
        cwd: dir,
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=./steward.sqlite",
          "--allow-write=./steward.sqlite",
          "--allow-env=STEWARD_INSTALLATION_ID",
          import.meta.resolve("../review_intake.ts"),
          "list",
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1", STEWARD_INSTALLATION_ID: id },
        signal: AbortSignal.timeout(7000),
      }).output();
      if (id === "18") {
        check(
          result.code === 1 && !result.stdout.length &&
            new TextDecoder().decode(result.stderr).trim() ===
              JSON.stringify({ ok: false, error: "database" }),
        );
      } else {
        const data = JSON.parse(new TextDecoder().decode(result.stdout));
        check(
          result.code === 0 && !result.stderr.length && data.ok &&
            data.pending.length === 1 && data.pending[0].issue === 42 &&
            data.pending[0].revision === 1 &&
            data.pending[0].updatedAt === updatedAt,
        );
      }
      check(!q.get(42) && !q.outbox.pending().length);
    }
    q.receive(opened(7));
    q.receive(opened(9));
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "UPDATE history SET ts='2025-01-01 00:00:00',detail='' WHERE event='opened'",
      );
    } finally {
      db.close();
    }
    for (const raw of ["", "18", "017"]) {
      const command = new Deno.Command("deno", {
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=" + path,
          "--allow-write=" + path,
          "--allow-env=STEWARD_INSTALLATION_ID",
          "queue_monitor.ts",
          "aging",
          path,
          "60000",
          "600",
          "1",
        ],
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1", STEWARD_INSTALLATION_ID: raw },
        signal: AbortSignal.timeout(7000),
      });
      const rejected = await command.output();
      check(
        rejected.code === 1 && !rejected.stdout.length &&
          new TextDecoder().decode(rejected.stderr).trim() ===
            "Queue monitor unavailable.",
      );
      check(!q.progress.read("aging")?.position);
    }
    check(q.requestMode("emergency"));
    await observe("backlog", "waiting");
    await observe("aging", "waiting");
    const alerts = () =>
      q.outbox.pending("discord").filter((op) => op.event === "aging");
    check(!alerts().length && q.requestMode("running"));
    await observe("aging", "processed");
    check(q.progress.read("aging")?.position === 7 && alerts().length === 1);
    const previous = q.observations.report(Date.now() + 600000)?.find((r) =>
      r.key === "aging"
    );
    check(previous?.phase === "overdue");
    await observe("aging", "processed");
    check(q.progress.read("aging")?.position === 9);
    await observe("aging", "idle");
    check(
      alerts().map((o) => o.issue).join() === "7,9" && alerts().every((o) =>
        o.tries === 0
      ) && !q.occupied(),
    );
  } finally {
    q.close();
    Deno.removeSync(dir, { recursive: true });
  }
}
if (import.meta.main) await exerciseQueueMonitor();
