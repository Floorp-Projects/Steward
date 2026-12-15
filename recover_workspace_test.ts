import { initializeReceiver } from "./receiver_store.ts";
import { DatabaseSync } from "node:sqlite";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { initializeChannel } from "./manager_channel.ts";
import { recoverWorkspace } from "./recover_workspace.ts";
import { profile } from "./testing/manager_process.ts";
import { snapshotDigest } from "./snapshot.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected recovery preflight");
}
Deno.test("復旧前の照合では運転・試行・管理先と停止予定を突き合わせ、別案件や旧台帳を更新しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const temporary = () => Deno.makeTempFileSync({ dir: ".test" });
  const queue = temporary(),
    channel = temporary(),
    file = temporary(),
    other = temporary();
  new Queue(queue).close();
  initializeReceiver(queue, 17, true);
  const binding = { lineage: crypto.randomUUID(), profile };
  const db = new DatabaseSync(channel),
    peer = new DatabaseSync(other),
    q = new Queue(queue);
  try {
    initializeChannel(db, binding);
    initializeChannel(peer, { ...binding, lineage: crypto.randomUUID() });
    Deno.writeTextFileSync(file, JSON.stringify(binding));
    q.receive(opened(8));
    check(q.claim(undefined, binding.lineage)?.attempt === 1);
    const inspect = (action = "--check", generation = "8/1", path = channel) =>
      recoverWorkspace([action, generation, queue, path, file], 17);
    const before = [queue, channel, other].map(snapshotDigest);
    for (const id of [undefined, 18]) {
      for (const action of ["--check", "--orphan"]) {
        let refused = false;
        try {
          recoverWorkspace([action, "8/1", queue, channel, file], id);
        } catch {
          refused = true;
        }
        check(refused);
      }
    }
    const original = JSON.stringify(binding);
    for (
      const ambiguous of [
        '{"lineage":"other",' + original.slice(1),
        original.replace('"uid":', '"uid":9999,"uid":'),
      ]
    ) {
      check(original !== ambiguous);
      Deno.writeTextFileSync(file, ambiguous);
      let refused = false;
      try {
        inspect();
      } catch {
        refused = true;
      }
      check(refused);
    }
    Deno.writeTextFileSync(file, original);
    check(inspect() === "owner-unconfirmed");
    check(inspect("--pending") === "mismatch");
    check(inspect("--check", "8/1", other) === "mismatch");
    check(inspect("--orphan", "8/2") === "mismatch");
    check(inspect("--orphan", "9/1") === "mismatch");
    Deno.writeTextFileSync(
      file,
      JSON.stringify({ ...binding, lineage: crypto.randomUUID() }),
    );
    check(inspect("--orphan") === "mismatch");
    check(
      [queue, channel, other].every((path, i) =>
        snapshotDigest(path) === before[i]
      ),
    );
    Deno.writeTextFileSync(file, JSON.stringify(binding));
    db.exec(
      "CREATE TABLE channel_inventory_hold(id INTEGER PRIMARY KEY,lineage TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO channel_inventory_hold VALUES(1,?)").run(
      binding.lineage,
    );
    db.exec(
      "INSERT INTO channel_frame VALUES(1,'synthetic',1,x'00','claimed',NULL)",
    );
    const held = snapshotDigest(channel);
    check(inspect() === "inventory-held" && snapshotDigest(channel) === held);
    db.prepare("UPDATE channel_inventory_hold SET lineage=?").run(
      crypto.randomUUID(),
    );
    check(inspect() === "mismatch");
    db.exec("DELETE FROM channel_inventory_hold");
    for (const phase of ["waiting", "claimed", "answered"]) {
      db.prepare("UPDATE channel_frame SET phase=?").run(phase);
      const busy = snapshotDigest(channel);
      check(
        inspect() === "channel-pending" && snapshotDigest(channel) === busy,
      );
    }
    db.exec("DELETE FROM channel_frame");
    check(q.requestMode("emergency"));
    check(inspect() === "pending" && inspect("--orphan") === "mismatch");
    check(q.occupied() && !q.stopPlan(q.get(8)!));
    const writer = new DatabaseSync(queue);
    try {
      const invalid = [
        null,
        {},
        { ref: "saved", next: { stage: "qa", sha: "short" } },
        { ref: "saved", next: { stage: "queued", reason: "unknown" } },
        {
          ref: "saved",
          next: { stage: "blocked", reason: "lost", hold: "invalid" },
        },
      ];
      for (const value of invalid) {
        writer.prepare("INSERT OR REPLACE INTO stops VALUES(8,1,?)").run(
          JSON.stringify(value),
        );
        check(inspect() === "mismatch" && inspect("--pending") === "mismatch");
      }
      writer.exec("INSERT OR REPLACE INTO stops VALUES(8,2,'{}')");
      check(inspect() === "mismatch" && inspect("--pending") === "mismatch");
    } finally {
      writer.close();
    }
    check(!db.prepare("SELECT 1 FROM channel_frame").get());
  } finally {
    q.close();
    peer.close();
    db.close();
    for (const path of [queue, channel, file, other]) Deno.removeSync(path);
  }
});
Deno.test("復旧コマンドは暗黙の対象や新規 DB を作らない", () => {
  const path = ".test/not-created-" + crypto.randomUUID();
  for (
    const args of [[], ["--orphan", "8/1", path, path, path], [
      "--check",
      "08/1",
      path,
      path,
      path,
    ], ["--start", "1/1", path, path, path]]
  ) {
    let failed = false;
    try {
      recoverWorkspace(args);
    } catch {
      failed = true;
    }
    check(failed);
  }
  try {
    Deno.statSync(path);
    throw Error("Unrequested creation");
  } catch (e) {
    check(e instanceof Deno.errors.NotFound);
  }
});
