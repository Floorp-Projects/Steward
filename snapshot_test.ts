import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { MockServices } from "./outbox.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Snapshot mismatch");
}
Deno.test("隔離コピーは送信後に古くなっても読み取り専用で集計し、破損・別世代・付随ファイルを拒否", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/source.sqlite", copy = dir + "/offline.sqlite";
  let q = new Queue(path);
  const receiver = new MockServices();
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    check(q.claim()?.issue === 1);
    q.outbox.drain({
      lookup: () => ({ kind: "unknown" }),
      apply(key, op) {
        receiver.apply(key, op);
        throw Error("lost");
      },
    });
    const pending = q.outbox.pending();
    check(
      pending.some((p) => p.uncertain) && pending.some((p) => !p.uncertain),
    );
    q.close();
    snapshotDigest(path);
    Deno.copyFileSync(path, copy);
    q = new Queue(path);
    const digest = snapshotDigest(copy);
    q.outbox.drain(receiver);
    check(q.outbox.pending().length < pending.length);
    const count = receiver.effects().length;
    const state = inspectSnapshot(copy, digest);
    check(
      state?.working === 1 && state.outstanding === pending.length &&
        state.uncertain === pending.filter((p) => p.uncertain).length,
    );
    check(state.releaseAllowed === false && state.branchChecks === 0);
    check(state.jiraTransitions === 0);
    check(
      snapshotDigest(copy) === digest && receiver.effects().length === count,
    );
    check(!inspectSnapshot(copy, "sha256:" + "0".repeat(64)));
    for (const suffix of ["-wal", "-journal", "-shm"]) {
      Deno.writeTextFileSync(copy + suffix, "pending");
      check(!inspectSnapshot(copy, digest));
      Deno.removeSync(copy + suffix);
    }
    Deno.truncateSync(copy, 512);
    check(
      !inspectSnapshot(copy, digest) &&
        !inspectSnapshot(copy, snapshotDigest(copy)),
    );
    check(!inspectSnapshot(dir + "/absent", digest));
  } finally {
    q.close();
    receiver.close();
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile) Deno.removeSync(dir + "/" + entry.name);
    }
    Deno.removeSync(dir);
  }
});
