import data from "./legacy.synthetic.json" with { type: "json" };
import { inspectGap } from "./discord_gap.ts";
import { snapshotDigest } from "./snapshot.ts";
import { Queue } from "./queue.ts";
import { DatabaseSync } from "node:sqlite";
import { DiscordInbox } from "./discord_inbox.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected gap summary");
}
Deno.test("切断区間の独立した一覧と受信台帳を双方向に照合し、履歴を処理せず件数だけ返す", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  try {
    const queue = dir + "/queue",
      delivery = dir + "/delivery",
      history = dir + "/history";
    const q = new Queue(queue), db = new DatabaseSync(delivery);
    try {
      const inbox = new DiscordInbox(db);
      check(inbox.delivery.threads.import(data.legacy, data.candidate).ok);
      for (const messageId of ["9", "10", "11", "12", "13", "100", "101"]) {
        const n = {
          messageId,
          accountId: "11",
          guildId: "22",
          channelId: messageId === "13" ? "45" : "44",
          generation: 1,
        };
        if (messageId === "11") inbox.withdraw(n);
        else {
          check(inbox.claim(n));
          if (messageId !== "12") check(inbox.finish(n, "denied"));
        }
      }
    } finally {
      db.close();
      q.close();
    }
    const copy = (path: string) => ({ path, digest: snapshotDigest(path) });
    const a = copy(queue), b = copy(delivery);
    const write = (ids: unknown, after = "9", through = "100") => {
      Deno.writeTextFileSync(
        history,
        JSON.stringify(["11", "22", "44", 1, after, through, ids]),
      );
      return copy(history);
    };
    const original = write(["10", "12", "13", "99"]);
    const result = await inspectGap(a, b, original);
    check(
      result && result.matched === 1 && result.unresolved === 1 &&
        result.conflicts === 1 && result.absent === 1 && result.localOnly === 2,
    );
    check(!JSON.stringify(result).includes("44"));
    const empty = await inspectGap(a, b, write([], "13", "99"));
    check(empty && Object.values(empty).every((x) => x === 0));
    check(await inspectGap(a, b, original) === null);
    Deno.writeTextFileSync(
      history,
      JSON.stringify(["11", "22", "44", 2, "13", "99", []]),
    );
    check(await inspectGap(a, b, copy(history)) === null);
    const huge = await inspectGap(
      a,
      b,
      write(["18446744073709551615"], "101", "18446744073709551615"),
    );
    check(huge?.absent === 1);
    check(
      await inspectGap(a, b, write([], "101", "18446744073709551616")) === null,
    );
    for (
      const bad of [
        ["10", "10"],
        ["10", "9"],
        ["13", "12"],
        ["101"],
        ["09"],
        [12],
        ["/pause"],
        null,
      ]
    ) {
      check(await inspectGap(a, b, write(bad)) === null);
    }
    check(await inspectGap(a, b, write([], "100", "9")) === null);
    check(
      snapshotDigest(queue) === a.digest &&
        snapshotDigest(delivery) === b.digest,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
