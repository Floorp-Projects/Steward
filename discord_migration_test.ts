import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { prepareDiscordMigration } from "./discord_migration.ts";
import { inspectDiscord } from "./discord_snapshot.ts";
import { type Copy, snapshotDigest } from "./snapshot.ts";
import { readHandoff } from "./legacy_store.ts";
import fixture from "./legacy.synthetic.json" with { type: "json" };

function check(value: unknown): asserts value {
  if (!value) throw Error("Discord migration mismatch");
}
const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
function files() {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const save = (name: string, value: unknown) => {
    const path = dir + "/" + name;
    Deno.writeTextFileSync(path, JSON.stringify(value));
    return copy(path);
  };
  const path = dir + "/queue";
  const q = new Queue(path);
  try {
    q.receive(opened(fixture.legacy.threads[0].issue));
  } finally {
    q.close();
  }
  const queue = copy(path),
    source = save("approved", fixture.legacy),
    legacy = save("export", fixture.legacy),
    candidate = save("candidate", fixture.candidate);
  const prepare = (a = legacy, b = candidate, c = source, d = queue) =>
    prepareDiscordMigration(d, c, a, b, dir);
  const outputs = () =>
    Array.from(Deno.readDirSync(dir)).filter((x) =>
      x.name.startsWith("migration-")
    );
  return {
    dir,
    save,
    queue,
    source,
    legacy,
    candidate,
    prepare,
    outputs,
    [Symbol.dispose]() {
      Deno.removeSync(dir, { recursive: true });
    },
  };
}
Deno.test("初回移行の別ファイルを再読込し、既存担当と返信順・未処理数・停止条件を独立に再照合する", async () => {
  using f = files();
  const result = await f.prepare();
  check(
    result && result.threads === 2 && result.reports === 2 &&
      result.requests === 2 && result.replies === 3 && result.pending === 1 &&
      result.pendingReplies === 2 && !result.releaseAllowed,
  );
  check(f.outputs().length === 1);
  const text = JSON.stringify(result);
  for (const value of ["bot-1", "reply-1", "thread-1", f.dir]) {
    check(!text.includes(value));
  }
  const delivery = copy(f.dir + "/" + result.file);
  check(result.digest === delivery.digest);
  const review = await inspectDiscord(
    f.queue,
    delivery,
    f.source,
    result.checkpoint,
  );
  check(
    review?.checkpointVerified && review.registrationsVerified &&
      !review.steward && !review.releaseAllowed &&
      review.pendingUnsent === result.pendingUnsent,
  );
  const db = new DatabaseSync(delivery.path, { readOnly: true });
  try {
    for (const expected of fixture.legacy.threads) {
      const row = readHandoff(db, expected.issue);
      check(
        row?.owner === "legacy" && row.generation === 0 &&
          row.thread === expected.thread,
      );
      check(JSON.stringify(row.replies) === JSON.stringify(expected.replies));
    }
    for (
      const table of [
        "discord_routes",
        "discord_posts",
        "discord_creations",
        "discord_incoming",
      ]
    ) check(!db.prepare("SELECT 1 FROM " + table).get());
  } finally {
    db.close();
  }
  for (const c of [f.queue, f.source, f.legacy, f.candidate]) {
    check(snapshotDigest(c.path) === c.digest);
  }
});
Deno.test("初回登録前から両側で同じ案件、添付、依頼や返信に欠落・入替があれば独立した控えで拒否", async () => {
  using f = files();
  for (
    const change of [
      "issue",
      "report",
      "request",
      "reply",
      "order",
      "account",
      "state",
    ]
  ) {
    const value = structuredClone(fixture.legacy);
    const first = value.threads[0];
    switch (change) {
      case "issue":
        value.threads.pop();
        break;
      case "report":
        first.reports[1] = "report-4";
        break;
      case "request":
        first.requests.pop();
        break;
      case "reply":
        first.replies.pop();
        break;
      case "order":
        first.replies.reverse();
        break;
      case "account":
        value.account = "bot-9";
        break;
      case "state":
        first.replies[1].state = "handled";
        break;
    }
    const a = f.save("export", value), b = f.save("candidate", value);
    check(!await f.prepare(a, b));
    check(!await f.prepare(f.save("valid", fixture.legacy), b));
    check(!f.outputs().length);
  }
});
Deno.test("同一ファイルの二重指定、照合値違い、変更後の控え、使用済キューから新しい配信台帳を作らない", async () => {
  using f = files();
  check(!await f.prepare(f.source));
  check(!await f.prepare(f.legacy, f.legacy));
  const wrong: Copy = { ...f.source, digest: "sha256:" + "0".repeat(64) };
  check(!await f.prepare(f.legacy, f.candidate, wrong));
  const db = new DatabaseSync(f.queue.path);
  try {
    db.exec("INSERT INTO discord_commands VALUES('synthetic')");
  } finally {
    db.close();
  }
  check(!await f.prepare());
  check(!await f.prepare(f.legacy, f.candidate, f.source, copy(f.queue.path)));
  const fresh = f.dir + "/fresh";
  new Queue(fresh).close();
  f.save("approved", fixture.candidate);
  check(!await f.prepare(f.legacy, f.candidate, f.source, copy(fresh)));
  check(!f.outputs().length);
});
Deno.test("控えへのハードリンクを別の旧側台帳として扱わない", async () => {
  using f = files();
  const alias = f.dir + "/alias";
  Deno.linkSync(f.source.path, alias);
  check(!await f.prepare(copy(alias)));
  check(!f.outputs().length);
});
Deno.test("照合中に元と同内容でもファイルの版が変われば未確定の候補を残さない", async () => {
  using f = files();
  for (const c of [f.source, f.legacy, f.candidate]) {
    const original = Deno.readTextFileSync(c.path);
    const pending = f.prepare();
    check(f.outputs().length === 1);
    Deno.writeTextFileSync(c.path, original + "\n");
    check(!await pending);
    check(!f.outputs().length);
    Deno.writeTextFileSync(c.path, original);
  }
});
Deno.test("旧投稿の成否が未確認なら新規台帳で処理を再開しない", async () => {
  using f = files();
  const db = new DatabaseSync(f.queue.path);
  try {
    const updated = db.prepare(
      "UPDATE operations SET tries=1,error='delivery uncertain' WHERE target='discord'",
    ).run();
    check(updated.changes > 0);
  } finally {
    db.close();
  }
  check(!await f.prepare(f.legacy, f.candidate, f.source, copy(f.queue.path)));
  check(!f.outputs().length);
});
