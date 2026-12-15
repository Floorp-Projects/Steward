import { DatabaseSync } from "node:sqlite";
import { ServiceObservations } from "./service_observations.ts";
function check(v: unknown): asserts v {
  if (!v) throw Error("Unexpected receiver observation");
}
function read(o: ServiceObservations, now: number) {
  const row = o.report(now)?.find((r) => r.key === "githubReceiver");
  check(row);
  return row;
}
Deno.test("受付失敗は再起動・後続成功・旧担当の終了をまたいで残し、監視期限と別に集計", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const db = new DatabaseSync(path);
  let now = 10;
  try {
    const old = new ServiceObservations(db);
    check(read(old, now).phase === "unobserved");
    const first = old.receiver(() => now);
    first.pulse();
    first.response(400);
    now = 20;
    first.response(413);
    now = 30;
    first.response(503);
    now = 40;
    first.response(503);
    first.drain();
    first.stop();
    check(read(old, now).phase === "stopped");
    const fresh = new DatabaseSync(path);
    try {
      const o = new ServiceObservations(fresh);
      const current = o.receiver(() => now);
      now = 100;
      current.pulse();
      current.response(202);
      current.response(204);
      const row = read(o, 60100);
      check(
        row.phase === "scheduled" && row.result === "intakeErrors" &&
          row.failed === 40 && row.rejected === 20,
      );
      check(read(o, 60101).phase === "overdue");
      check(read(o, 99).phase === "unknown");
      now = 86400040;
      current.pulse();
      const later = read(o, now);
      check(
        later.phase === "scheduled" && later.result === "idle" &&
          later.failed === 40,
      );
      const next = old.receiver(() => now);
      next.pulse();
      next.response(503);
      now += 500;
      next.response(503);
      current.drain();
      now += 500;
      current.response(503);
      current.response(409);
      current.stop();
      const late = read(o, now);
      check(
        late.phase === "scheduled" && late.failed === now &&
          late.lastAt === now - 1000 && late.recentConflictAt === now,
      );
      next.stop();
      const stopped = read(o, now);
      check(stopped.phase === "stopped" && stopped.failed === now);
    } finally {
      fresh.close();
    }
  } finally {
    db.close();
    Deno.removeSync(path);
  }
});

Deno.test("受信監視の書込競合中は待たずに失敗時刻を保持し、未登録の旧担当は交代後に登録しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const db = new DatabaseSync(path), peer = new DatabaseSync(path);
  try {
    const o = new ServiceObservations(db);
    let now = 100;
    const stale = o.receiver(() => now);
    peer.exec("BEGIN IMMEDIATE");
    stale.pulse();
    stale.drain();
    peer.exec("ROLLBACK");
    const watch = o.receiver(() => now);
    watch.pulse();
    stale.response(503);
    stale.stop();
    check(read(o, 100).phase === "scheduled");
    peer.exec("BEGIN IMMEDIATE");
    now = 200;
    const started = performance.now();
    watch.response(503);
    watch.response(409);
    check(performance.now() - started < 1000);
    peer.exec("ROLLBACK");
    now = 300;
    watch.pulse();
    const row = read(o, now);
    check(
      row.phase === "scheduled" && row.failed === 200 &&
        row.recentConflictAt === 200,
    );
    db.exec("UPDATE intake_observation SET failed=600");
    check(read(o, 500).phase === "unknown");
    db.exec("DROP TABLE intake_observation");
    watch.stop();
    check(read(o, 500).phase === "unknown");
    check(o.report()?.find((r) => r.key === "worker")?.phase === "unobserved");
  } finally {
    peer.close();
    db.close();
    Deno.removeSync(path);
  }
});
Deno.test("旧受信監視を引き継ぎ、409 を他の 4xx と独立に残し、24 時間で警告を解消", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      `CREATE TABLE intake_observation(id INTEGER PRIMARY KEY, owner TEXT NOT NULL,pulse INTEGER NOT NULL,stopped INTEGER,rejected INTEGER,failed INTEGER);
 INSERT INTO intake_observation VALUES(1,'old',1,NULL,1,NULL)`,
    );
    const o = new ServiceObservations(db);
    const before = read(o, 10);
    check(
      before.phase === "scheduled" && before.rejected === 1 &&
        before.recentConflictAt === null,
    );
    let now = 10;
    const watch = o.receiver(() => now);
    watch.pulse();
    watch.response(400);
    now = 20;
    watch.response(409);
    const first = read(o, now);
    check(
      first.phase === "scheduled" && first.recentConflictAt === 20 &&
        first.rejected === 20,
    );
    now = 30;
    watch.response(409);
    now = 40;
    watch.response(413);
    watch.stop();
    const next = new ServiceObservations(db);
    const fresh = next.receiver(() => now);
    fresh.pulse();
    fresh.response(204);
    const after = read(next, now);
    check(
      after.phase === "scheduled" && after.recentConflictAt === 30 &&
        after.rejected === 40,
    );
    now = 86400030;
    fresh.pulse();
    const expired = read(next, now);
    check(
      expired.phase === "scheduled" && expired.recentConflictAt === null &&
        expired.result === "intakeErrors",
    );
  } finally {
    db.close();
  }
});
