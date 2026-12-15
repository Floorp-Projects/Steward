import { prepareDiscordOwnership } from "./discord_ownership.ts";
import { DiscordInbox } from "./discord_inbox.ts";
import { discordDelivery } from "./discord_delivery.ts";
import { DiscordFixture, target } from "./testing/services.ts";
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
Deno.test("コピー全件を切替、外部成功直後は切り戻しを拒否、照合後の往復でも既送信と処理済み返信を再生しない", async () => {
  using f = files();
  const start = await f.prepare();
  check(start);
  const initial = copy(f.dir + "/" + start.file);
  const transfer = (d: Copy, checkpoint: string, owner: "legacy" | "steward") =>
    prepareDiscordOwnership(
      copy(f.queue.path),
      d,
      f.dir,
      f.source,
      checkpoint,
      owner,
    );
  check(!await transfer(initial, start.checkpoint, "steward"));
  const one = await transfer(initial, start.checkpoint, "legacy");
  check(
    one && one.owner === "steward" && one.transferred === 2 &&
      !one.releaseAllowed,
  );
  const remote = new DiscordFixture();
  async function pass(file: string, generation: number, lost: boolean) {
    const q = new Queue(f.queue.path),
      db = new DatabaseSync(f.dir + "/" + file);
    try {
      const store = new DiscordInbox(db).delivery;
      for (const row of fixture.legacy.threads) {
        check(store.threads.get(row.issue)?.generation === generation);
      }
      const adapter = discordDelivery(store, {
        reviewed: () => ({ ...target, generation }),
        canPublish: () => true,
        request: (r) => remote.request(r),
      });
      remote.loseReply = lost;
      if (lost) {
        check(
          store.threads.complete(
            target.issue,
            "steward",
            generation,
            "reply-2",
          ),
        );
      } else {check(
          !store.threads.complete(
            target.issue,
            "steward",
            generation,
            "reply-2",
          ),
        );}
      await q.outbox.drainRoutes(() => adapter, false, "discord");
      check(remote.posts.length === 1);
    } finally {
      db.close();
      q.close();
    }
    const d = copy(f.dir + "/" + file);
    const summary = await inspectDiscord(copy(f.queue.path), d, f.source);
    check(summary?.checkpoint && summary.pendingReplies === 1);
    return { summary, d, point: summary.checkpoint };
  }
  const waiting = await pass(one.file, 1, true);
  check(waiting.summary.unconfirmed === 1);
  check(!await transfer(waiting.d, waiting.point, "steward"));
  const saved = await pass(one.file, 1, false);
  check(saved.summary.confirmed === 1 && !saved.summary.unconfirmed);
  check(!await transfer(saved.d, one.checkpoint, "steward"));
  const back = await transfer(saved.d, saved.point, "steward");
  check(
    back && back.owner === "legacy" && back.confirmed === 1 &&
      back.pendingReplies === 1,
  );
  const three = await transfer(
    copy(f.dir + "/" + back.file),
    back.checkpoint,
    "legacy",
  );
  check(three && three.confirmed === 1 && three.transferred === 2);
  const calls = remote.calls.length;
  check((await pass(three.file, 3, false)).summary.confirmed === 1);
  check(remote.calls.length === calls);
  check(snapshotDigest(initial.path) === initial.digest);
});
Deno.test("途中の 1 件が別担当、更新無効、または想定外の書込みなら一括候補を破棄", async () => {
  for (const fault of ["mixed", "ignore", "extra"]) {
    using f = files();
    const start = await f.prepare();
    check(start);
    const path = f.dir + "/" + start.file;
    const db = new DatabaseSync(path);
    try {
      if (fault === "mixed") {
        db.exec("UPDATE legacy SET owner='steward' WHERE issue=900002");
      } else if (fault === "ignore") {
        db.exec(
          "CREATE TRIGGER fail_transfer BEFORE UPDATE OF owner ON legacy WHEN OLD.issue=900002 BEGIN SELECT RAISE(IGNORE); END;",
        );
      } else {db.exec(
          "CREATE TABLE incidental(n INTEGER);CREATE TRIGGER extra AFTER UPDATE OF owner ON legacy BEGIN INSERT INTO incidental VALUES(1); END;",
        );}
    } finally {
      db.close();
    }
    const current = copy(path);
    const before = await inspectDiscord(f.queue, current, f.source);
    check(before?.checkpoint);
    check(
      !await prepareDiscordOwnership(
        f.queue,
        current,
        f.dir,
        f.source,
        before.checkpoint,
        "legacy",
      ),
    );
    check(snapshotDigest(path) === current.digest);
    check(
      !Array.from(Deno.readDirSync(f.dir)).some((e) =>
        e.name.startsWith("ownership-")
      ),
    );
  }
});
Deno.test("キューと受信が同一ファイルでも元を更新せず担当世代だけを進める", async () => {
  using f = files();
  const db = new DatabaseSync(f.queue.path);
  try {
    const inbox = new DiscordInbox(db);
    check(
      inbox.delivery.threads.importInventory(fixture.legacy, fixture.candidate)
        .ok,
    );
  } finally {
    db.close();
  }
  const both = copy(f.queue.path);
  const before = await inspectDiscord(both, both, f.source);
  check(before?.checkpoint);
  const report = await prepareDiscordOwnership(
    both,
    both,
    f.dir,
    f.source,
    before.checkpoint,
    "legacy",
  );
  check(
    report?.combined && report.transferred === 2 &&
      report.pendingUnsent === before.pendingUnsent,
  );
  const after = copy(f.dir + "/" + report.file);
  check(
    (await inspectDiscord(after, after, f.source, report.checkpoint))
      ?.steward === 2,
  );
  check(snapshotDigest(both.path) === both.digest);
});
