import { DatabaseSync } from "node:sqlite";
import { Checkpoints } from "./checkpoints.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { connect } from "./worker.ts";

const fixture = new Uint8Array([97, 98, 99]);
function check(ok: boolean) {
  if (!ok) throw Error("Checkpoint assertion failed");
}
async function rejects(promise: Promise<unknown>) {
  try {
    await promise;
  } catch {
    return;
  }
  throw Error("Expected rejection");
}

Deno.test("案件と役割ごとの不変な成果を再起動後も復元し、別案件・別役割・古い試行を拒否", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const queue = Deno.makeTempFileSync({ dir: ".test" });
  const data = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(queue), store = new Checkpoints(data);
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    const first = q.claim()!;
    q.saveSession(first, "implement", "session-a", "initial");
    const input = fixture.slice();
    const saving = store.save(q, first, "implement", "session-a", input);
    input.fill(0);
    const ref = await saving;
    check(
      ref.endsWith(
        "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      ),
    );
    const events = q.history().length;
    check(
      await store.save(q, first, "implement", "session-a", fixture) === ref,
    );
    check(q.history().length === events);
    await rejects(store.save(q, first, "implement", "session-a", input));
    q.saveSession(first, "verify", "session-v", ref);
    await rejects(store.restore(q, first, "verify"));
    await rejects(store.save(q, first, "verify", "session-a", fixture));
    q.release(first, ref, { stage: "reporter", reason: "waiting" });
    const other = q.claim()!;
    q.saveSession(other, "implement", "session-b", ref);
    await rejects(store.restore(q, other, "implement"));
    q.release(other, "saved", { stage: "reporter", reason: "waiting" });
    q.answer(1, "reply");
    const next = q.claim()!;
    q.close();
    store.close();
    q = new Queue(queue);
    store = new Checkpoints(data);
    await rejects(store.save(q, first, "implement", "session-a", input));
    await rejects(store.restore(q, first, "implement"));
    const result = await store.restore(q, next, "implement");
    check(result.toHex() === fixture.toHex());
    result.fill(0);
    check(
      (await store.restore(q, next, "implement")).toHex() === fixture.toHex(),
    );
    await rejects(store.save(q, next, "implement", "session-a", input));
    const inputRefs = { report: "r", criteria: "c", diff: "d", evidence: "e" };
    const acp = {
      resume: (id: string) => id === "session-a",
      create: () => {
        throw Error("Unnecessary creation");
      },
    };
    check(connect(q, next, "implement", acp, inputRefs) === "session-a");
    check(
      q.sessions().find((s) => s.role === "implement" && s.issue === 1)
        ?.attempt === next.attempt,
    );
    check(
      (await store.restore(q, next, "implement")).toHex() === fixture.toHex(),
    );
    const newer = await store.save(q, next, "implement", "session-a", input);
    check(newer !== ref);
    q.saveSession(next, "implement", "session-a", ref);
    await rejects(store.restore(q, next, "implement"));
    q.saveSession(next, "implement", "session-a", newer);
    const db = new DatabaseSync(data);
    try {
      db.prepare("UPDATE checkpoints SET bytes=? WHERE ref=?").run(
        fixture,
        newer,
      );
    } finally {
      db.close();
    }
    await rejects(store.restore(q, next, "implement"));
    await rejects(store.save(q, next, "implement", "session-a", input));
  } finally {
    store.close();
    q.close();
    Deno.removeSync(queue);
    Deno.removeSync(data);
  }
});

Deno.test("停止・保留・機密での読み書きを拒否し、照合中に停止した場合も返さない", async () => {
  const q = new Queue(), store = new Checkpoints();
  try {
    q.receive(opened(1));
    q.receive(opened(2), false, "hidden", "security");
    const secret = q.get(2)!;
    await rejects(store.save(q, secret, "review", "s", fixture));
    await rejects(store.restore(q, secret, "review"));
    const job = q.claim()!;
    q.saveSession(job, "review", "s", "initial");
    await store.save(q, job, "review", "s", fixture);
    const read = store.restore(q, job, "review");
    const write = store.save(q, job, "review", "s", fixture);
    q.setMode("paused");
    // Both digests can settle first. Observe both rejections before yielding.
    await Promise.all([rejects(read), rejects(write)]);
    q.setMode("emergency");
    await rejects(store.restore(q, job, "review"));
    q.setMode("running");
    q.prepareStop(job, "ref", { stage: "blocked", reason: "stop" });
    await rejects(store.save(q, job, "review", "s", fixture));
    await rejects(store.restore(q, job, "review"));
  } finally {
    store.close();
    q.close();
  }
});

Deno.test("保存後にキュー更新が失敗しても、同内容の再登録まで未公開の成果を返さない", async () => {
  const q = new Queue(), store = new Checkpoints();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    q.saveSession(job, "triage", "s", "initial");
    const publish = q.saveSession.bind(q);
    q.saveSession = () => {
      throw Error("Unavailable");
    };
    await rejects(store.save(q, job, "triage", "s", fixture));
    q.saveSession = publish;
    await rejects(store.restore(q, job, "triage"));
    await rejects(store.save(q, job, "triage", "s", new Uint8Array([0])));
    await store.save(q, job, "triage", "s", fixture);
    check((await store.restore(q, job, "triage")).toHex() === fixture.toHex());
  } finally {
    store.close();
    q.close();
  }
});

Deno.test("ハッシュ計算中に入れ替わった役割セッションを古い処理で上書きしない", async () => {
  const q = new Queue(), store = new Checkpoints();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    q.saveSession(job, "investigate", "old", "initial");
    const saving = store.save(q, job, "investigate", "old", fixture);
    q.saveSession(job, "investigate", "fresh", "replacement");
    await rejects(saving);
    check(q.sessions()[0].ref === "replacement");
    const ref = await store.save(
      q,
      job,
      "investigate",
      "fresh",
      new Uint8Array([0]),
    );
    const reading = store.restore(q, job, "investigate");
    q.saveSession(job, "investigate", "newer", ref);
    await rejects(reading);
    check((await store.restore(q, job, "investigate")).length === 1);
  } finally {
    store.close();
    q.close();
  }
});

Deno.test("成果確定からキュー反映までの間の別接続の変更を上書きしない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (const edit of ["session", "ref", "pause", "resume", "priority"]) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const q = new Queue(path),
      peer = new Queue(path),
      store = new Checkpoints();
    try {
      q.receive(opened(1));
      const job = q.claim()!;
      q.saveSession(job, "implement", "first", "initial");
      const publish = q.saveSession.bind(q);
      q.saveSession = (...args) => {
        if (edit === "session") {
          peer.saveSession(job, "implement", "replacement", "initial");
        }
        if (edit === "ref") {
          peer.saveSession(job, "implement", "first", "changed");
        }
        if (edit === "pause" || edit === "resume") peer.setMode("paused");
        if (edit === "resume") peer.setMode("running");
        if (edit === "priority") peer.rank(1, 1, "change", "human");
        return publish(...args);
      };
      await rejects(store.save(q, job, "implement", "first", fixture));
      const row = peer.sessions()[0];
      check(
        row.session === (edit === "session" ? "replacement" : "first") &&
          row.ref === (edit === "ref" ? "changed" : "initial"),
      );
      await rejects(store.restore(peer, job, "implement"));
    } finally {
      store.close();
      peer.close();
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("保存と復元の照合中に一時停止と再開を挟めば以前の確認を使わない", async () => {
  const q = new Queue(), store = new Checkpoints();
  try {
    q.receive(opened(1));
    const job = q.claim()!;
    q.saveSession(job, "implement", "s", "initial");
    await store.save(q, job, "implement", "s", fixture);
    const read = store.restore(q, job, "implement");
    const write = store.save(q, job, "implement", "s", fixture);
    q.setMode("paused");
    q.setMode("running");
    await Promise.all([rejects(read), rejects(write)]);
    check(
      (await store.restore(q, job, "implement")).toHex() === fixture.toHex(),
    );
  } finally {
    store.close();
    q.close();
  }
});
