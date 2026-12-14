import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { snapshot } from "./controls.ts";

// Synthetic workload. No production timing assumptions or persistent inputs.
export function exerciseHistory(size: number) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path);
  try {
    q.receive(opened(1));
    q.receive(opened(2), false, "private", "security");
    const db = new DatabaseSync(path);
    try {
      db.prepare(
        `WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
 INSERT INTO history(issue,event,detail)
 SELECT CASE WHEN n%10=0 THEN 2 ELSE 1 END,'resumed','private' FROM seq`,
      ).run(size);
    } finally {
      db.close();
    }
    const heap = Deno.memoryUsage().heapUsed, start = performance.now();
    const page = snapshot(q, { id: "reader", grants: ["view"] }, undefined, {
      historyBefore: size / 2,
    }, false);
    const elapsedMs = Math.round(performance.now() - start);
    const heapDelta = Deno.memoryUsage().heapUsed - heap;
    if (
      page.metrics.resumed !== size - Math.floor(size / 10) ||
      page.history.length !== 25 ||
      page.historyNext !== page.history[0].id || page.history.some((h, i) =>
        h.issue !== 1 || h.id >= size / 2 ||
        (i > 0 && page.history[i - 1].id >= h.id)
      ) ||
      JSON.stringify(page).includes("private")
    ) {
      throw Error("History projection mismatch");
    }
    return { size, elapsedMs, heapDelta };
  } finally {
    q.close();
    Deno.removeSync(path);
  }
}
if (import.meta.main) console.log(exerciseHistory(100000));
