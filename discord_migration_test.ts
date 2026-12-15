import { matchesUnsent } from "./discord_progress.ts";
import { syntheticArchives } from "./testing/discord_archive.ts";
import {
  confirmStoppedTransfer,
  recordDiscordArchive,
  reviewDiscordArchives,
} from "./discord_archive.ts";
import {
  measureInventory,
  type MeasurementSource,
} from "./discord_measure_inventory.ts";
import {
  reviewCandidateContent,
  reviewMeasurements,
  reviewTransferContent,
} from "./discord_measurement_review.ts";
import {
  prepareDiscordOwnership,
  prepareMeasuredOwnership,
} from "./discord_ownership.ts";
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
    result && result.measurementsCompared === false && result.threads === 2 &&
      result.reports === 2 &&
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
      } else {
        check(
          !store.threads.complete(
            target.issue,
            "steward",
            generation,
            "reply-2",
          ),
        );
      }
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
  const previous = copy(f.dir + "/" + back.file);
  check(!await transfer(previous, back.checkpoint, "legacy"));
  const latest = structuredClone(fixture.legacy);
  latest.threads[0].replies[1].state = "handled";
  latest.threads[0].requests[0].state = "done";
  const record = { checkpoint: back.checkpoint, inventory: latest };
  const evidence = {
    exported: f.save("current", record),
    reviewed: f.save("reviewed", record),
  };
  const three = await prepareDiscordOwnership(
    copy(f.queue.path),
    previous,
    f.dir,
    f.source,
    back.checkpoint,
    "legacy",
    evidence,
  );
  check(
    three?.legacyProgressCompared && three.completedOnLegacy === 1 &&
      three.pendingRequests === 0,
  );
  const verified = new DatabaseSync(f.dir + "/" + three.file, {
    readOnly: true,
  });
  try {
    check(
      verified.prepare(
        "SELECT generation FROM inherited_completions WHERE ref='request-1'",
      ).get()?.generation === 2,
    );
    check(
      verified.prepare(
        "SELECT generation FROM inherited_completions WHERE ref='reply-2'",
      ).get()?.generation === 1,
    );
  } finally {
    verified.close();
  }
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
    const limits = { minMs: 50, maxMs: 100, attempts: 1, windowMs: 2000 };
    check(
      inbox.retries.claim(target.accountId, 1000, limits, 0).started === 1000,
    );
    let refused = false;
    try {
      inbox.retries.claim("9999", 5000, limits, 0);
    } catch {
      refused = true;
    }
    check(refused && !db.isTransaction);
  } finally {
    db.close();
  }
  const both = copy(f.queue.path);
  const before = await inspectDiscord(both, both, f.source);
  check(
    before?.checkpoint && before.gateway?.notBefore === 3000 &&
      !before.gateway.routeVerified,
  );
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
  // Both files have a complete queue AND delivery history. Combining halves
  // can otherwise verify the wrong side of the ownership boundary.
  for (
    const [q, d, point] of [[both, after, report.checkpoint], [
      after,
      both,
      before.checkpoint,
    ]] as const
  ) {
    check(!await inspectDiscord(q, d, f.source, point));
    check(!await inspectDiscord(q, d, f.source));
    check(
      snapshotDigest(q.path) === q.digest &&
        snapshotDigest(d.path) === d.digest,
    );
  }
  check(
    !await prepareDiscordOwnership(
      both,
      after,
      f.dir,
      f.source,
      report.checkpoint,
      "steward",
    ),
  );
  const verified = await inspectDiscord(
    after,
    after,
    f.source,
    report.checkpoint,
  );
  check(
    verified?.steward === 2 && verified.gateway?.notBefore === 3000 &&
      verified.gateway.retained === 1 && !verified.gateway.routeVerified &&
      !verified.releaseAllowed,
  );
  check(snapshotDigest(both.path) === both.digest);
});
Deno.test("旧側で進んだ依頼と連続返信だけを取り込み、件数が同じ別のスレッドや順序の逆転を拒否", async () => {
  using f = files();
  const start = await f.prepare();
  check(start);
  const d = copy(f.dir + "/" + start.file);
  const verify = (a: unknown, b: unknown = a, key = start.checkpoint) =>
    prepareDiscordOwnership(
      f.queue,
      d,
      f.dir,
      f.source,
      start.checkpoint,
      "legacy",
      {
        exported: f.save("progress", { checkpoint: key, inventory: a }),
        reviewed: f.save("inspection", {
          checkpoint: start.checkpoint,
          inventory: b,
        }),
      },
    );
  const next = structuredClone(fixture.legacy);
  next.threads[0].requests[0].state = "done";
  next.threads[0].replies[1].state = "handled";
  next.threads[0].replies[2].state = "handled";
  check(!await verify(next, fixture.legacy));
  check(!await verify(next, next, "sha256:" + "0".repeat(64)));
  for (
    const fault of [
      "rewind",
      "gap",
      "order",
      "issue",
      "thread",
      "report",
      "request",
      "extra",
      "account",
      "owner",
    ]
  ) {
    const invalid = structuredClone(next);
    const row = invalid.threads[0];
    switch (fault) {
      case "rewind":
        row.requests[1].state = "pending";
        break;
      case "gap":
        row.replies[1].state = "pending";
        break;
      case "order":
        row.replies.reverse();
        break;
      case "issue":
        row.issue++;
        break;
      case "thread":
        row.thread = "thread-3";
        break;
      case "report":
        row.reports[0] = "report-3";
        break;
      case "request":
        row.requests[0].id = "request-7";
        break;
      case "extra":
        row.replies.push({ id: "reply-9", state: "pending" });
        break;
      case "account":
        invalid.account = "bot-2";
        break;
      case "owner":
        row.owner = "steward";
        break;
    }
    check(!await verify(invalid));
  }
  check(
    !Array.from(Deno.readDirSync(f.dir)).some((e) =>
      e.name.startsWith("ownership-")
    ),
  );
  const reordered = structuredClone(next);
  reordered.threads[0].reports.reverse();
  reordered.threads[0].requests.reverse();
  reordered.threads.reverse();
  const result = await verify(next, reordered);
  check(
    result?.completedOnLegacy === 3 && !result.pendingReplies &&
      !result.pendingRequests && !result.releaseAllowed,
  );
  check(snapshotDigest(d.path) === d.digest);
  const db = new DatabaseSync(f.dir + "/" + result.file);
  try {
    const store = new DiscordInbox(db).delivery.threads;
    check(!store.complete(target.issue, "steward", 1, "reply-2"));
    check(!store.complete(target.issue, "steward", 1, "reply-3"));
    check(!store.complete(target.issue, "steward", 1, "request-1"));
  } finally {
    db.close();
  }
});
Deno.test("進捗証拠の重複・更新や複数完了の途中失敗で元の台帳を維持し、候補を残さない", async () => {
  using f = files();
  const start = await f.prepare();
  check(start);
  const path = f.dir + "/" + start.file;
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TRIGGER stop_batch BEFORE INSERT ON inherited_completions WHEN NEW.ref='reply-3' BEGIN SELECT RAISE(ABORT,'stop'); END;",
    );
  } finally {
    db.close();
  }
  const input = copy(path);
  const data = structuredClone(fixture.legacy);
  data.threads[0].replies[1].state = "handled";
  data.threads[0].replies[2].state = "handled";
  const body = { checkpoint: start.checkpoint, inventory: data };
  const exported = f.save("latest", body), reviewed = f.save("review", body);
  const run = (other: Copy) =>
    prepareDiscordOwnership(
      f.queue,
      input,
      f.dir,
      f.source,
      start.checkpoint,
      "legacy",
      { exported, reviewed: other },
    );
  check(!await run(exported));
  check(!await run(reviewed));
  check(!await run({ ...reviewed, digest: "sha256:" + "0".repeat(64) }));
  check(
    !Array.from(Deno.readDirSync(f.dir)).some((e) =>
      e.name.startsWith("ownership-")
    ),
  );
  check(snapshotDigest(path) === input.digest);
  const before = await inspectDiscord(
    f.queue,
    input,
    f.source,
    start.checkpoint,
  );
  check(
    before?.checkpointVerified && before.pendingReplies === 2 &&
      !before.steward,
  );
});
function records(f: ReturnType<typeof files>) {
  const entries = fixture.legacy.threads.flatMap((t) =>
    [
      ...t.reports,
      ...t.requests.map((r) => r.id),
      ...t.replies.map((r) => r.id),
    ].map((id, i) => ({
      issue: t.issue,
      id,
      size: 3,
      digest: "sha256:" + String(i + 1).repeat(64),
    }))
  );
  function record(role: "source" | "legacy" | "candidate") {
    return {
      version: 1,
      role,
      inventory: f[role].digest,
      entries: structuredClone(entries),
    };
  }
  return {
    source: record("source"),
    legacy: record("legacy"),
    candidate: record("candidate"),
  };
}
function compare(f: ReturnType<typeof files>, r: ReturnType<typeof records>) {
  return prepareDiscordMigration(
    f.queue,
    f.source,
    f.legacy,
    f.candidate,
    f.dir,
    {
      source: f.save("a", r.source),
      legacy: f.save("b", r.legacy),
      candidate: f.save("c", r.candidate),
    },
  );
}
Deno.test("添付・依頼・返信の三者照合は順不同で照合値や別名を出力せず、空のスレッドも保持", async () => {
  using f = files();
  const r = records(f);
  r.candidate.entries.reverse();
  const result = await compare(f, r);
  check(
    result?.measurementsCompared && !result.releaseAllowed &&
      result.threads === 2 && result.reports === 2 && result.requests === 2 &&
      result.replies === 3,
  );
  const text = JSON.stringify(result);
  for (const item of r.source.entries) {
    check(!text.includes(item.id) && !text.includes(item.digest));
  }
});
Deno.test("同じ別名で内容だけが異なる場合や同一要素の重複、対応違い、共通欠落を登録前に保留", async () => {
  using f = files();
  for (const role of ["source", "legacy", "candidate"] as const) {
    for (const i of [0, 2, 5]) {
      const r = records(f);
      r[role].entries[i].digest = "sha256:" + "f".repeat(64);
      check(!await compare(f, r));
    }
  }
  for (
    const change of [
      (r: ReturnType<typeof records>) => r.candidate.entries[0].size++,
      (r: ReturnType<typeof records>) => r.legacy.entries[0].issue++,
      (r: ReturnType<typeof records>) =>
        r.source.entries[1] = r.source.entries[0],
      (r: ReturnType<typeof records>) =>
        r.candidate.inventory = f.legacy.digest,
      (r: ReturnType<typeof records>) => r.source.role = "legacy",
      (r: ReturnType<typeof records>) =>
        Object.assign(r.source.entries[0], { body: "synthetic" }),
      (r: ReturnType<typeof records>) =>
        Object.values(r).forEach((v) => v.entries.pop()),
      (r: ReturnType<typeof records>) =>
        Object.values(r).forEach((v) => v.entries[0].size = -1),
      (r: ReturnType<typeof records>) =>
        Object.values(r).forEach((v) => v.entries[0].digest = "invalid"),
    ]
  ) {
    const r = records(f);
    change(r);
    check(!await compare(f, r));
  }
  check(f.outputs().length === 0);
});
Deno.test("照合記録の変更・削除や表の消失を移管前のチェックポイントで検出", async () => {
  using f = files();
  const created = await compare(f, records(f));
  check(created);
  const delivery = copy(f.dir + "/" + created.file);
  const checkPoint = created.checkpoint;
  check(
    (await inspectDiscord(f.queue, delivery, f.source, checkPoint))
      ?.measurementRecordPresent,
  );
  for (
    const sql of [
      "UPDATE discord_measurements SET binding='sha256:" + "f".repeat(64) + "'",
      "DELETE FROM discord_measurements",
      "DROP TABLE discord_measurements",
    ]
  ) {
    const path = f.dir + "/changed";
    Deno.copyFileSync(delivery.path, path);
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    const changed = copy(path);
    check(!await inspectDiscord(f.queue, changed, f.source, checkPoint));
    check(
      !await prepareDiscordOwnership(
        f.queue,
        changed,
        f.dir,
        f.source,
        checkPoint,
        "legacy",
      ),
    );
  }
});
Deno.test("再照合時に全員一致の異なる照合値や古いチェックポイントを拒否し、識別子を返さない", async () => {
  using f = files();
  const r = records(f);
  const result = await compare(f, r);
  check(result);
  const delivery = copy(f.dir + "/" + result.file);
  const run = (checkpoint: string) =>
    reviewMeasurements(f.queue, delivery, checkpoint, f, {
      source: f.save("source-record", r.source),
      legacy: f.save("legacy-record", r.legacy),
      candidate: f.save("candidate-record", r.candidate),
    });
  const confirmed = await run(result.checkpoint);
  check(
    confirmed?.initialMeasurementsVerified && !confirmed.releaseAllowed &&
      confirmed.replies === 3 && confirmed.reports === 2 &&
      confirmed.requests === 2,
  );
  check(
    !JSON.stringify(confirmed).includes("sha256:") &&
      !JSON.stringify(confirmed).includes("reply-"),
  );
  check(!await run("sha256:" + "0".repeat(64)));
  for (const item of Object.values(r)) {
    item.entries[0].digest = "sha256:" + "f".repeat(64);
  }
  check(!await run(result.checkpoint));
  check(copy(delivery.path).digest === delivery.digest);
});
Deno.test("照合中に記録と呼び出し元のハッシュが同時更新されても開始時の版から動かない", async () => {
  using f = files();
  const r = records(f);
  const measurements = {
    source: f.save("a", r.source),
    legacy: f.save("b", r.legacy),
    candidate: f.save("c", r.candidate),
  };
  const pending = prepareDiscordMigration(
    f.queue,
    f.source,
    f.legacy,
    f.candidate,
    f.dir,
    measurements,
  );
  check(f.outputs().length === 1);
  const input = measurements.candidate;
  Deno.writeTextFileSync(input.path, JSON.stringify(r.candidate) + "\n");
  input.digest = snapshotDigest(input.path);
  check(!await pending && !f.outputs().length);
});
Deno.test("合成バイト列を分割して計測し、同じ長さで内容だけが変わった添付では移管しない", async () => {
  using f = files();
  const r = records(f);

  const read = (role: "source" | "legacy" | "candidate", changed = false) =>
    measureInventory(f[role], role, {
      timeoutMs: 3000,
      maxBytes: 100,
      open: (ref) => {
        const { id } = ref;
        const bytes = new TextEncoder().encode(
          id === "report-1"
            ? (changed ? "abd" : "abc")
            : id === "reply-1"
            ? ""
            : "合成",
        );
        return Promise.resolve({
          ...ref,
          size: bytes.byteLength,
          stream: new ReadableStream<Uint8Array>({
            start(c) {
              for (const value of bytes) c.enqueue(Uint8Array.of(value));
              c.close();
            },
          }),
        });
      },
    }, new AbortController().signal);
  for (const role of ["source", "legacy", "candidate"] as const) {
    const measured = await read(role);
    check(
      measured && measured.entries.length === 7 && measured.entries.find((e) =>
            e.id === "report-1"
          )?.digest ===
          "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" &&
        measured.entries.find((e) => e.id === "reply-1")?.size === 0,
    );
    r[role] = measured;
  }
  const changed = await read("candidate", true);
  check(
    changed && !await compare(f, { ...r, candidate: changed }) &&
      !f.outputs().length,
  );
  check((await compare(f, r))?.measurementsCompared);
});
Deno.test("移管計測は不足・超過・累計上限・中断・期限切れ・入力の変更で部分記録を返さない", async () => {
  using f = files();
  for (
    const mode of [
      "short",
      "long",
      "total",
      "abort",
      "timeout",
      "changed",
      "issue",
      "id",
      "role",
      "inventory",
    ]
  ) {
    let calls = 0, cancelled = 0;
    const ac = new AbortController();
    const copy = f.save("measured-" + mode, fixture.legacy);
    const result = await measureInventory(copy, "legacy", {
      timeoutMs: mode === "timeout" ? 100 : 2000,
      maxBytes: mode === "total" ? 3 : 100,
      open: (ref) => {
        calls++;
        if (mode === "changed" && calls === 1) {
          Deno.writeTextFileSync(copy.path, "{}");
          copy.digest = snapshotDigest(copy.path);
        }
        return Promise.resolve({
          id: mode === "id" ? "report-999" : ref.id,
          issue: mode === "issue" ? 123 : ref.issue,
          role: mode === "role" ? "source" : ref.role,
          inventory: mode === "inventory" ? "invalid" : ref.inventory,
          size: mode === "short" ? 3 : mode === "long" ? 1 : 2,
          stream: new ReadableStream<Uint8Array>({
            start(c) {
              if (mode === "abort") {
                ac.abort();
                return;
              }
              if (mode === "timeout") return;
              c.enqueue(Uint8Array.of(1, 2));
              c.close();
            },
            cancel() {
              cancelled++;
            },
          }),
        });
      },
    }, ac.signal);
    check(result === null);
    if (mode === "timeout" || mode === "abort") check(cancelled === 1);
    if (mode === "total") check(calls === 2);
    if (mode === "changed") check(calls === 7);
  }
});
Deno.test("移管後に候補から再読込した内容を初回の控えに結び付け、同じ長さの変更・照合途中の台帳差し替えを拒否", async () => {
  using f = files();
  let value = 42, mutate = false;
  const source: MeasurementSource = {
    timeoutMs: 3000,
    maxBytes: 100,
    open: (ref) => {
      if (mutate) {
        mutate = false;
        Deno.writeTextFileSync(
          f.legacy.path,
          JSON.stringify(fixture.legacy) + " ",
        );
        f.legacy.digest = snapshotDigest(f.legacy.path);
      }
      return Promise.resolve({
        ...ref,
        size: 1,
        stream: new Blob([Uint8Array.of(ref.id === "reply-2" ? value : 11)])
          .stream(),
      });
    },
  };
  const signal = new AbortController().signal;
  const records = {
    source: f.source,
    legacy: f.legacy,
    candidate: f.candidate,
  };
  for (const role of ["source", "legacy", "candidate"] as const) {
    const data = await measureInventory(f[role], role, source, signal);
    check(data);
    data.entries.reverse();
    records[role] = f.save(role + "-data", data);
  }
  const result = await prepareDiscordMigration(
    f.queue,
    f.source,
    f.legacy,
    f.candidate,
    f.dir,
    records,
  );
  check(result);
  const delivery = copy(f.dir + "/" + result.file);
  const review = () =>
    reviewCandidateContent(
      f.queue,
      delivery,
      result.checkpoint,
      f,
      records,
      source,
      signal,
    );
  const verified = await review();
  check(
    verified?.candidateContentVerified && !verified.releaseAllowed &&
      !JSON.stringify(verified).includes("reply-2"),
  );
  const all = (
    sources: Parameters<typeof reviewTransferContent>[5],
    stop = signal,
  ) =>
    reviewTransferContent(
      f.queue,
      delivery,
      result.checkpoint,
      f,
      records,
      sources,
      stop,
    );
  const readers = () => ({
    source: { ...source },
    legacy: { ...source },
    candidate: { ...source },
  });
  const transfer = (
    input: Copy,
    checkpoint: string,
    from: "legacy" | "steward",
    fault: string,
  ) => {
    const inventory = structuredClone(fixture.legacy);
    if (fault === "new") inventory.threads[1].reports.push("report-4");
    const data = {
      checkpoint,
      inventory,
      ...(from === "steward" ? { owner: from } : {}),
    };
    const evidence = {
      exported: f.save("latest", data),
      reviewed: f.save("review", data),
    };
    const sources = readers(), stop = new AbortController();
    let reads = 0;
    sources.source.open = (ref, s) => {
      reads++;
      if (fault === "new") throw Error("Unnecessary content read");
      if (fault === "abort") stop.abort();
      if (fault === "swap") {
        Deno.writeTextFileSync(
          evidence.reviewed.path,
          JSON.stringify(data) + " ",
        );
        evidence.reviewed.digest = snapshotDigest(evidence.reviewed.path);
      }
      return source.open(ref, s);
    };
    const promise = prepareMeasuredOwnership(
      f.queue,
      input,
      f.dir,
      checkpoint,
      from,
      evidence,
      { inventories: f, records, sources, signal: stop.signal },
    );
    return promise.then((result) => {
      if (fault === "new") check(reads === 0);
      return result;
    });
  };
  const first = await transfer(delivery, result.checkpoint, "legacy", "ok");
  check(
    first?.transferContentVerified && first.legacyProgressCompared &&
      !first.releaseAllowed,
  );
  const moved = copy(f.dir + "/" + first.file);
  for (const fault of ["new", "abort", "swap", "content"]) {
    if (fault === "content") value++;
    check(!await transfer(moved, first.checkpoint, "steward", fault));
    if (fault === "content") value--;
  }
  check(
    [...Deno.readDirSync(f.dir)].filter((e) => e.name.startsWith("ownership-"))
      .length === 1,
  );
  const back = await transfer(moved, first.checkpoint, "steward", "ok");
  check(
    back?.rollbackProgressCompared && back.transferContentVerified &&
      !back.releaseAllowed && back.pendingReplies === 2,
  );
  check(snapshotDigest(moved.path) === moved.digest);
  const complete = await all(readers());
  check(
    complete?.transferContentVerified && complete.reports === 2 &&
      complete.requests === 2 && complete.replies === 3 &&
      complete.releaseAllowed === false &&
      !JSON.stringify(complete).includes("reply-"),
  );
  for (const role of ["source", "legacy", "candidate"] as const) {
    for (const fault of ["bytes", "issue", "abort", "unavailable"]) {
      const partial = readers(), stop = new AbortController();
      let failed = false, later = 0;
      for (const side of ["source", "legacy", "candidate"] as const) {
        partial[side].open = async (ref, s) => {
          if (failed && side !== role) later++;
          const data = await source.open(ref, s);
          if (side !== role || ref.id !== "reply-2") return data;
          failed = true;
          if (fault === "abort") stop.abort();
          if (fault === "unavailable") throw Error("private");
          return fault === "issue"
            ? { ...data, issue: 900002 }
            : { ...data, stream: new Blob([Uint8Array.of(8)]).stream() };
        };
      }
      check(!await all(partial, stop.signal));
      check(failed && later === 0);
    }
  }
  value++;
  check(!await review());
  value--;
  mutate = true;
  check(!await review());
});

Deno.test("切り戻しの最新全件照合で新着・巻戻し・処理飛ばし・誤った照合地点を拒否する", async () => {
  using f = files();
  const initial = await f.prepare();
  check(initial);
  const first = await prepareDiscordOwnership(
    f.queue,
    copy(f.dir + "/" + initial.file),
    f.dir,
    f.source,
    initial.checkpoint,
    "legacy",
  );
  check(first);
  const d = copy(f.dir + "/" + first.file);
  const db = new DatabaseSync(d.path);
  try {
    check(
      new DiscordInbox(db).delivery.threads.complete(
        target.issue,
        "steward",
        1,
        "reply-2",
      ),
    );
  } finally {
    db.close();
  }
  d.digest = snapshotDigest(d.path);
  const state = await inspectDiscord(f.queue, d, f.source);
  check(state?.checkpoint);
  const checkpoint = state.checkpoint;
  const current = structuredClone(fixture.legacy);
  current.threads[0].replies[1].state = "handled";
  const observed = { checkpoint, owner: "steward", inventory: current };
  const run = (latest: unknown, review: unknown = latest) =>
    prepareDiscordOwnership(
      f.queue,
      d,
      f.dir,
      f.source,
      checkpoint,
      "steward",
      {
        exported: f.save("latest", latest),
        reviewed: f.save("review", review),
      },
    );
  const count = () =>
    Array.from(Deno.readDirSync(f.dir)).filter((row) =>
      row.name.startsWith("ownership-")
    ).length;
  const before = count();
  for (
    const fault of [
      "report",
      "request",
      "reply",
      "newThread",
      "rewind",
      "ahead",
      "order",
      "collision",
      "owner",
      "checkpoint",
      "missing",
    ]
  ) {
    const input = structuredClone(observed);
    const row = input.inventory.threads[0];
    switch (fault) {
      case "report":
        row.reports.push("report-8");
        break;
      case "request":
        row.requests.push({ id: "request-8", state: "pending" });
        break;
      case "reply":
        row.replies.push({ id: "reply-8", state: "pending" });
        break;
      case "newThread":
        input.inventory.threads.push({
          ...input.inventory.threads[1],
          issue: 900003,
          thread: "thread-3",
        });
        break;
      case "rewind":
        row.replies[1].state = "pending";
        break;
      case "ahead":
        row.replies[2].state = "handled";
        break;
      case "order":
        row.replies.reverse();
        break;
      case "collision":
        input.inventory.threads[1].reports.push("report-1");
        break;
      case "owner":
        input.owner = "legacy";
        break;
      case "checkpoint":
        input.checkpoint = first.checkpoint;
        break;
      case "missing":
        input.inventory.threads.pop();
        break;
    }
    check(!await run(input));
    check(!await run(observed, input));
  }
  check(!await run({ checkpoint, inventory: current }));
  const changed = structuredClone(observed);
  changed.inventory.threads[1].reports.push("report-9");
  const swapped = {
    exported: f.save("swap-export", changed),
    reviewed: f.save("swap-review", changed),
  };
  const pending = prepareDiscordOwnership(
    f.queue,
    d,
    f.dir,
    f.source,
    checkpoint,
    "steward",
    swapped,
  );
  swapped.exported = f.save("replacement-export", observed);
  swapped.reviewed = f.save("replacement-review", observed);
  check(!await pending);
  check(count() === before);
  const other = structuredClone(observed);
  other.inventory.threads.reverse();
  other.inventory.threads[1].reports.reverse();
  const back = await run(observed, other);
  check(
    back && back.rollbackProgressCompared && back.owner === "legacy" &&
      back.pendingReplies === 1 && !back.completedOnLegacy &&
      !back.legacyProgressCompared && !back.releaseAllowed,
  );
  check(snapshotDigest(d.path) === d.digest);
});

Deno.test("移行JSONで重複した項目を後の値だけで照合せず、別の行の同名項目と区別する", async () => {
  using f = files();
  const raw = JSON.stringify(fixture.legacy);
  for (
    const [field, prior] of [
      ['"threads":', '"threads":[]'],
      ['"replies":', '"repl\\u0069es" : [{"id":"reply-9","state":"pending"}]'],
      ['"state":', '"state":"done"'],
      ['"issue":', '"issue":900002'],
      ['"account":', '"account":"bot-2"'],
    ]
  ) {
    const duplicate = raw.replace(field, prior + "," + field);
    check(duplicate !== raw);
    Deno.writeTextFileSync(f.legacy.path, duplicate);
    check(!await f.prepare(copy(f.legacy.path)));
  }
  check(f.outputs().length === 0);
  Deno.writeTextFileSync(
    f.legacy.path,
    JSON.stringify(fixture.legacy, null, 2).replace(
      '"threads"',
      '"thr\\u0065ads"',
    ),
  );
  check((await f.prepare(copy(f.legacy.path)))?.pendingReplies === 2);
});

Deno.test("内容記録と進捗に重複があると正しい後続項目があっても台帳を作成しない", async () => {
  using f = files();
  const r = records(f);
  const bad = (name: string, item: unknown, key: string, earlier: unknown) => {
    const path = f.dir + "/" + name, text = JSON.stringify(item);
    const field = JSON.stringify(key) + ":";
    const duplicate = text.replace(
      field,
      field + JSON.stringify(earlier) + "," + field,
    );
    check(duplicate !== text);
    Deno.writeTextFileSync(path, duplicate);
    return copy(path);
  };
  const partial = bad("bad", r.candidate, "digest", 'sha256:fake"\\:discard');
  check(
    !await prepareDiscordMigration(
      f.queue,
      f.source,
      f.legacy,
      f.candidate,
      f.dir,
      {
        source: f.save("a", r.source),
        legacy: f.save("b", r.legacy),
        candidate: partial,
      },
    ),
  );
  check(f.outputs().length === 0);
  const start = await compare(f, r);
  check(start);
  const progress = { checkpoint: start.checkpoint, inventory: fixture.legacy };
  check(
    !await prepareDiscordOwnership(
      f.queue,
      copy(f.dir + "/" + start.file),
      f.dir,
      f.source,
      start.checkpoint,
      "legacy",
      {
        exported: f.save("latest", progress),
        reviewed: bad(
          "old",
          progress,
          "checkpoint",
          "sha256:" + "0".repeat(64),
        ),
      },
    ),
  );
  check(
    ![...Deno.readDirSync(f.dir)].some((row) =>
      row.name.startsWith("ownership-")
    ),
  );
});

for (const empty of [false, true]) {
  Deno.test(
    "Discord 保存コピーから初回の全項目を再計測し、引継ぎと切り戻しを確認 empty=" +
      empty,
    async () => {
      using f = files();
      const data = structuredClone(fixture.legacy);
      if (empty) {
        for (const row of data.threads) {
          row.reports = [];
          row.requests = [];
          row.replies = [];
        }
      }
      const inventories = empty
        ? {
          source: f.save("s0", data),
          legacy: f.save("l0", data),
          candidate: f.save("c0", data),
        }
        : f;
      const fileset = syntheticArchives(f.dir, inventories, empty);
      const initial = await prepareDiscordMigration(
        f.queue,
        inventories.source,
        inventories.legacy,
        inventories.candidate,
        f.dir,
        fileset.records,
      );
      check(initial);
      const input = {
        queue: f.queue,
        delivery: copy(f.dir + "/" + initial.file),
        inventories,
        ...fileset,
        checkpoint: initial.checkpoint,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      };
      const review = await reviewDiscordArchives(input);
      check(
        review?.transferContentVerified && !review.releaseAllowed &&
          "reports" in review && review.reports === (empty ? 0 : 2),
      );
      check(!JSON.stringify(review).includes("reply-"));
      const transfer = (from: "legacy" | "steward") => {
        const progress = {
          inventory: data,
          checkpoint: input.checkpoint,
          ...(from === "steward" ? { owner: from } : {}),
        };
        return reviewDiscordArchives(input, {
          directory: f.dir,
          from,
          progress: {
            exported: f.save("progress", progress),
            reviewed: f.save("approved-progress", progress),
          },
        });
      };
      const first = await transfer("legacy");
      check(
        first && "file" in first && first.owner === "steward" &&
          !first.releaseAllowed,
      );
      input.delivery = copy(f.dir + "/" + first.file);
      input.checkpoint = first.checkpoint;
      const latest = { checkpoint: input.checkpoint, inventory: data };
      const evidence = {
        exported: f.save("post-export", latest),
        reviewed: f.save("post-review", latest),
      };
      const result = await confirmStoppedTransfer(input, "legacy", evidence);
      check(
        result?.stoppedProgressVerified &&
          result.pendingReplies === (empty ? 0 : 2) && !result.releaseAllowed,
      );
      check(
        result.pendingUnsent === first.pendingUnsent &&
          result.unsentReviewRequired && !result.unsentRecordsCompared,
      );
      const db = new DatabaseSync(f.queue.path, { readOnly: true });
      let reservations;
      try {
        reservations = db.prepare(
          "SELECT id,generation,tries,'not-sent' AS status FROM operations WHERE target='discord'",
        ).all();
      } finally {
        db.close();
      }
      const reviewUnsent = (record: unknown) =>
        confirmStoppedTransfer(input, "legacy", evidence, {
          exported: f.save("queue-export", record),
          reviewed: f.save("queue-reviewed", record),
        });
      const record = {
        checkpoint: input.checkpoint,
        from: "legacy",
        reservations,
      };
      check((await reviewUnsent(record))?.unsentRecordsCompared);
      for (
        const bad of [
          { ...record, from: "steward" },
          { ...record, checkpoint: initial.checkpoint },
          { ...record, reservations: [] },
          { ...record, reservations: [...reservations, ...reservations] },
          ...[{ generation: 3 }, { tries: 1 }, { id: 123456 }, {
            status: "unknown",
          }, { status: "sent" }].map((fields) => ({
            ...record,
            reservations: [
              { ...reservations[0], ...fields },
              ...reservations.slice(1),
            ],
          })),
        ]
      ) check(!await reviewUnsent(bad));
      const stop = new AbortController();
      const cancelled = confirmStoppedTransfer(
        { ...input, signal: stop.signal },
        "legacy",
        evidence,
      );
      stop.abort();
      check(!await cancelled);
      const changed = structuredClone(latest);
      changed.inventory.threads[1].requests.push({
        id: "request-8",
        state: "pending",
      });
      const swapped = confirmStoppedTransfer(input, "legacy", evidence);
      const updated = f.save("post-review", changed);
      check(!await swapped);
      check(
        !await confirmStoppedTransfer(input, "legacy", {
          ...evidence,
          reviewed: updated,
        }),
      );
      check(snapshotDigest(input.delivery.path) === input.delivery.digest);
      if (!empty) {
        check(
          !await reviewDiscordArchives({
            ...input,
            maxBytes: input.maxBytes - 1,
          }),
        );
        check(
          !await reviewDiscordArchives({
            ...input,
            signal: AbortSignal.abort(),
          }),
        );
        check(
          !await reviewDiscordArchives({
            ...input,
            archives: { ...input.archives, legacy: input.archives.source },
          }),
        );
        const original = input.archives.legacy;
        for (
          const change of [
            "UPDATE archive_meta SET role='candidate'",
            "UPDATE archive_meta SET inventory='different'",
            "DELETE FROM archive_items WHERE ref='report-2'",
            "INSERT INTO archive_items VALUES(900001,'report-7',0)",
            "UPDATE archive_items SET issue=900002 WHERE ref='request-1'",
            "UPDATE archive_chunks SET position=3 WHERE ref='report-1' AND position=2",
            "INSERT INTO archive_chunks VALUES('other',0,x'01')",
            "UPDATE archive_chunks SET body=zeroblob(length(body)) WHERE ref='reply-2'",
          ]
        ) {
          const path = Deno.makeTempFileSync({ dir: f.dir });
          Deno.copyFileSync(original.path, path);
          const db = new DatabaseSync(path);
          try {
            db.exec(change);
          } finally {
            db.close();
          }
          input.archives.legacy = copy(path);
          check(!await transfer("steward"));
        }
        input.archives.legacy = original;
        check(
          [...Deno.readDirSync(f.dir)].filter((x) =>
            x.name.startsWith("ownership-")
          ).length === 1,
        );
      }
      const back = await transfer("steward");
      check(
        back && "file" in back && back.owner === "legacy" &&
          back.transferContentVerified && !back.releaseAllowed &&
          back.pendingReplies === (empty ? 0 : 2),
      );
      if (!empty) {
        input.delivery = copy(f.dir + "/" + back.file);
        input.checkpoint = back.checkpoint;
        const thread = data.threads[0];
        thread.replies[2].state = "handled";
        check(!await transfer("legacy"));
        thread.replies[2].state = "pending";
        thread.replies[1].state = "handled";
        thread.requests[0].state = "done";
        const resumed = await transfer("legacy");
        check(
          resumed && "file" in resumed && resumed.completedOnLegacy === 2 &&
            resumed.pendingRequests === 0 && resumed.pendingReplies === 1,
        );
        input.delivery = copy(f.dir + "/" + resumed.file);
        input.checkpoint = resumed.checkpoint;
        thread.replies[1].state = "pending";
        check(!await transfer("steward"));
        thread.replies[1].state = "handled";
        const again = await transfer("steward");
        check(
          again && "file" in again && again.pendingRequests === 0 &&
            again.pendingReplies === 1,
        );
        const db = new DatabaseSync(f.dir + "/" + again.file, {
          readOnly: true,
        });
        try {
          const row = readHandoff(db, thread.issue);
          check(
            row?.generation === 4 && row.owner === "legacy" &&
              row.replies.filter((r) => r.state === "pending").map((r) => r.id)
                  .join() === "reply-3",
          );
        } finally {
          db.close();
        }
      }
      for (const item of Object.values(fileset.archives)) {
        check(snapshotDigest(item.path) === item.digest);
      }
    },
  );
}

Deno.test("計測中に台帳が差し替わるか停止した場合、初回照合記録の一部も採用しない", async () => {
  using f = files();
  const { archives, maxBytes } = syntheticArchives(f.dir, f);
  for (const abort of [true, false]) {
    const ac = new AbortController();
    const source = { ...f.source };
    const pending = recordDiscordArchive({
      inventory: source,
      archive: archives.source,
      role: "source",
      maxBytes,
      timeoutMs: 5000,
      signal: ac.signal,
    }, f.dir);
    if (abort) ac.abort();
    else {
      Deno.writeTextFileSync(source.path, JSON.stringify(fixture.legacy) + " ");
      source.digest = snapshotDigest(source.path);
    }
    check(!await pending);
    check(
      ![...Deno.readDirSync(f.dir)].some((row) =>
        row.name.startsWith("measurement-")
      ),
    );
  }
});
Deno.test("停止中の未送信照合は予約なしと上限到達を区別し、取消・受領済みを含めない", () => {
  using f = files();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      `CREATE TABLE operations(id, target,generation,tries,error,receipt,withdrawn);
 INSERT INTO operations VALUES(1,'discord',0,1,NULL,'receipt',0),
 (2,'discord',0,0,NULL,NULL,1),(3,'jira',0,0,NULL,NULL,0)`,
    );
    const checkpoint = f.queue.digest;
    const compare = (reservations: unknown[]) => {
      const value = { from: "steward", checkpoint, reservations };
      return matchesUnsent(db, checkpoint, "steward", reservations.length, {
        exported: f.save("independent-reservations", value),
        reviewed: f.save("reviewed-reservations", value),
      });
    };
    check(compare([]));
    db.exec("INSERT INTO operations VALUES(4,'discord',2,3,'not sent',NULL,0)");
    const item = { id: 4, generation: 2, tries: 3, status: "not-sent" };
    check(!compare([]) && compare([item]) && !compare([{ ...item, tries: 0 }]));
    check(!compare([{ ...item, id: 2 }]));
    db.exec("UPDATE operations SET withdrawn=1 WHERE id=4");
    check(!compare([item]) && compare([]));
  } finally {
    db.close();
  }
});
