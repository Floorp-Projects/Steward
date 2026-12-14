import { DatabaseSync } from "node:sqlite";
import { inspectArchivedArtifacts } from "./artifact_snapshot.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { mergeRepair } from "./testing/outcome.ts";
import { snapshotDigest } from "./snapshot.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected archive inspection");
}

Deno.test("履歴の原本を停止コピーで再実測し、別案件、内容違い、矛盾と非公開を拒否して判定を変更しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const directory = Deno.makeTempDirSync({ dir: ".test" });
  const path = directory + "/queue.sqlite", archive = directory + "/9.zip";
  const issue = 9281;
  try {
    const q = new Queue(path);
    let event: number;
    try {
      q.receive(opened(issue));
      await mergeRepair(q, issue, "2026-01-01T10:00:00Z");
      event = Number(q.history().find((r) => r.event === "result")!.id);
    } finally {
      q.close();
    }
    const digest = snapshotDigest(path);
    const inspect = () =>
      inspectArchivedArtifacts(
        { path, digest: snapshotDigest(path) },
        issue,
        event,
        directory,
      );
    check(!inspect());
    Deno.writeTextFileSync(archive, "abd");
    check(!inspect());
    Deno.writeTextFileSync(archive, "abc");
    const result = inspect();
    check(
      result?.files === 1 && result.originFiles === 0 &&
        result.measuredCases === 1 &&
        result.releaseAllowed === false,
    );
    check(!JSON.stringify(result).includes(String(issue)));
    check(
      !inspectArchivedArtifacts({ path, digest }, issue + 1, event, directory),
    );
    check(
      !inspectArchivedArtifacts({ path, digest }, issue, event + 1, directory),
    );
    check(snapshotDigest(path) === digest);
    const change = (sql: string) => {
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    change("UPDATE jobs SET hold='security'");
    check(!inspect());
    change("UPDATE jobs SET hold=NULL");
    check(inspect());
    change(
      `INSERT INTO github_artifact_origins VALUES(1,9,3,2,'${
        "a".repeat(39)
      }1',1001,2,
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',3)`,
    );
    check(!inspect());
    change("UPDATE github_artifact_origins SET attempt=1,bytes=4");
    check(!inspect());
    change("UPDATE github_artifact_origins SET bytes=3");
    check(inspect()?.originFiles === 1);
    change("DROP TABLE github_artifact_origins");
    check(inspect()?.originFiles === 0);
    change(
      "UPDATE history SET detail=json_set(detail,'$.evidence.artifacts[0].attempt',3) WHERE event='result'",
    );
    check(!inspect());
    check(!inspectArchivedArtifacts({ path, digest }, issue, event, directory));
  } finally {
    for (const item of Deno.readDirSync(directory)) {
      if (item.name === "queue.sqlite" || item.name === "9.zip") {
        Deno.removeSync(directory + "/" + item.name);
      }
    }
    Deno.removeSync(directory);
  }
});
