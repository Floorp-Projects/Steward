// Offline scheduling probe. No adapters, transport, account data or production DB.
import { Queue } from "./queue.ts";
import { DatabaseSync } from "node:sqlite";
Deno.mkdirSync(".test", { recursive: true });
const path = Deno.makeTempFileSync({ dir: ".test" });
const q = new Queue(path), db = new DatabaseSync(path);
try {
  const start = performance.now();
  db.exec("BEGIN IMMEDIATE");
  const insert = db.prepare(
    "INSERT INTO operations(issue,target,event,payload) VALUES(?,'jira','opened',?)",
  );
  const payload = "x".repeat(4096);
  for (let i = 1; i <= 16384; i++) insert.run(i, payload);
  db.exec("COMMIT");
  const filled = performance.now();
  let first = 0, stopped = false, reads = 0;
  await q.outbox.drainRoutes(
    () => {
      if (++reads === 1) {
        first = performance.now() - filled;
        setTimeout(() => {
          stopped = true;
        }, 0);
      }
    },
    false,
    "jira",
    () => stopped,
  );
  const pause = performance.now();
  const n = Number(
    db.prepare(
      "SELECT COUNT(*) AS n FROM operations WHERE tries=0 AND receipt IS NULL",
    ).get()!.n,
  );
  if (!reads || reads >= 16384 || n !== 16384 || !stopped) {
    throw Error("missed pause " + reads);
  }
  const resumed = performance.now();
  let all = 0;
  await q.outbox.drainRoutes(
    (op) => {
      if (op.issue !== ++all) throw Error("order");
    },
    false,
    "jira",
  );
  if (all !== 16384) throw Error("scan incomplete");
  console.log({
    seedMs: Math.round(filled - start),
    timeToFirstMs: Math.round(first),
    seenAtStop: reads,
    unspent: n,
    stopMs: Math.round(pause - filled),
    visited: all,
    scanMs: Math.round(performance.now() - resumed),
  });
} finally {
  db.close();
  q.close();
  Deno.removeSync(path);
}
