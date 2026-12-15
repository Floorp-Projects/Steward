import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";

// Exercise the monthly read path with a disposable synthetic SQLite file.
// This is a reproducible workload, not a latency target or production estimate.
function seed(path: string, n: number) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`BEGIN;
 WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<${n})
 INSERT INTO jobs(issue,stage,backlog,attempt) SELECT i,'queued',0,1 FROM ids;
 INSERT INTO history(issue,event,ts,detail)
 SELECT issue,'opened','2026-01-02 00:00:00','' FROM jobs;
 INSERT INTO history(issue,event,ts,detail)
 SELECT issue,'claimed','2026-01-02 00:00:10','' FROM jobs;
 INSERT INTO history(issue,event,ts,detail)
 SELECT issue,'reporter','2026-01-02 00:00:30','' FROM jobs;
 INSERT INTO history(issue,event,ts,detail)
 SELECT issue,'human-reopened','2026-01-02 01:00:00','' FROM jobs WHERE issue%5=0;
 INSERT INTO operations(issue,target,event,tries,payload,receipt)
 SELECT issue,'github','reporter',1,'{"job":{"attempt":1}}',
 json_object('kind','question','issue',issue,'attempt',1,'comment',issue,'botId',1,
 'created','2026-01-02T00:01:00Z') FROM jobs WHERE issue%4<>0;
 COMMIT;`);
  } finally {
    db.close();
  }
}

// A separate delivery process confirms the remaining replies. The reader
// must not count provisional rows or keep a stale snapshot after commit.
function checkWriter(q: Queue, path: string, n: number) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`BEGIN IMMEDIATE;
 INSERT INTO operations(issue,target,event,tries,payload,receipt)
 SELECT issue,'github','reporter',1,'{"job":{"attempt":1}}',
 json_object('kind','question','issue',issue,'attempt',1,'comment',issue,'botId',1,
 'created','2026-01-02T00:03:00Z') FROM jobs WHERE issue%4=0;`);
    measure(q, n);
    db.exec("COMMIT");
    measure(q, n, true);
  } finally {
    db.close();
  }
}
function measure(q: Queue, n: number, complete = false) {
  const start = performance.now();
  const report = q.outcomes.measure(
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-02-01T00:00:00Z"),
  );
  const elapsed = performance.now() - start;
  const r = report.firstResponse;
  if (
    r.eligible !== n || r.noReceipt !== (complete ? 0 : n / 4) ||
    r.count !== (complete ? n : 3 * n / 4) ||
    r.breakdownCount !== r.count ||
    r.meanSeconds !== (complete ? 90 : 60) ||
    r.meanWaitingSeconds !== (complete ? 70 : 40) ||
    r.meanWorkingSeconds !== 20 ||
    report.reopenReasons.total !== n / 5 ||
    report.reopenReasons.unclassified !== n / 5 ||
    report.regression.rate !== null
  ) throw Error("Monthly load results diverged");
  return Math.round(elapsed);
}

if (import.meta.main) {
  Deno.mkdirSync(".test", { recursive: true });
  for (const cases of [1000, 10000]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    try {
      new Queue(path).close();
      seed(path, cases);
      const q = new Queue(path);
      try {
        const firstMs = measure(q, cases);
        const samples = Array.from({ length: 5 }, () => measure(q, cases)).sort(
          (a, b) => a - b,
        );
        checkWriter(q, path, cases);
        console.log({
          cases,
          firstMs,
          medianMs: samples[2],
          maxRepeatMs: samples[4],
        });
      } finally {
        q.close();
      }
      const reopened = new Queue(path);
      try {
        measure(reopened, cases, true);
      } finally {
        reopened.close();
      }
    } finally {
      Deno.removeSync(path);
    }
  }
}
