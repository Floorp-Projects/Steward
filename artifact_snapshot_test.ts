import { DatabaseSync } from "node:sqlite";
import {
  auditArchivedArtifacts,
  inspectArchivedArtifacts,
} from "./artifact_snapshot.ts";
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
Deno.test("一括検査は共用ZIPを一度だけ数え、別案件の欠落・衝突・計測消失を見逃さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const directory = Deno.makeTempDirSync({ dir: ".test" });
  const path = directory + "/queue.sqlite";
  const audit = () =>
    auditArchivedArtifacts({ path, digest: snapshotDigest(path) }, directory);
  const file = (id: number) => directory + "/" + id + ".zip";
  try {
    const q = new Queue(path);
    try {
      for (const issue of [901, 902]) {
        q.receive(opened(issue));
        await mergeRepair(q, issue, "2026-01-01T10:00:00Z");
      }
    } finally {
      q.close();
    }
    Deno.writeTextFileSync(file(9), "abc");
    const shared = audit();
    check(
      shared?.decisions === 2 && shared.measuredCases === 2 &&
        shared.files === 1 && !shared.releaseAllowed,
    );
    const change = (sql: string) => {
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    const set = (expr: string) =>
      change(
        "UPDATE history SET detail=json_set(detail," + expr +
          ") WHERE event='result' AND issue=902",
      );
    set(
      "'$.evidence.plan.cases[1]',json_object('os','windows','name','extra')",
    );
    check(!audit());
    change(
      "UPDATE history SET detail=json_remove(detail,'$.evidence.plan.cases[1]') WHERE event='result' AND issue=902",
    );
    set("'$.evidence.artifacts[0].id',10");
    check(!audit());
    for (const mode of ["trial", "shadow"]) {
      set("'$.mode','" + mode + "'");
      const skipped = audit();
      check(
        skipped?.decisions === 1 && skipped.measuredCases === 1 &&
          skipped.withoutArtifacts === 0,
      );
    }
    set("'$.mode','unknown'");
    check(!audit());
    set("'$.mode','enforce'");
    Deno.writeTextFileSync(file(10), "abc");
    set("'$.evidence.artifacts[0].status','failed'");
    check(!audit());
    set("'$.qa','failed','$.stage','queued'");
    check(audit()?.decisions === 2);
    set("'$.evidence.artifacts[0].status','passed'");
    check(!audit());
    set("'$.qa','passed','$.stage','review'");
    check(audit()?.files === 2);
    // Simulate loss of the first file as soon as the second is opened.
    const stat = Deno.lstatSync;
    let first = "", removed = false;
    try {
      Deno.lstatSync = (p) => {
        if (typeof p === "string" && p.endsWith(".zip") && !removed) {
          if (!first) first = p;
          else if (first !== p) {
            Deno.removeSync(first);
            removed = true;
          }
        }
        return stat(p);
      };
      check(!audit() && removed);
    } finally {
      Deno.lstatSync = stat;
    }
    Deno.writeTextFileSync(first, "abc");
    check(audit()?.files === 2);
    Deno.writeTextFileSync(file(10), "bad");
    check(!audit());
    change("UPDATE jobs SET hold='security' WHERE issue=902");
    check(audit()?.decisions === 1);
    change("UPDATE jobs SET hold=NULL WHERE issue=902");
    set(
      "'$.evidence.artifacts[0].id',9,'$.run','1002/1','$.evidence.plan.runId',1002,'$.evidence.artifacts[0].runId',1002",
    );
    check(!audit());
    set("'$.evidence.artifacts',json('[]')");
    check(!audit());
    set("'$.evidenceVerified',json('false')");
    check(!audit());
    set("'$.qa','partial','$.stage','qa'");
    check(audit()?.withoutArtifacts === 1);
    change("UPDATE jobs SET hold='security' WHERE issue=901");
    check(!audit());
  } finally {
    for (const entry of Deno.readDirSync(directory)) {
      if (["9.zip", "10.zip", "queue.sqlite"].includes(entry.name)) {
        Deno.removeSync(directory + "/" + entry.name);
      }
    }
    Deno.removeSync(directory);
  }
});
