import { DatabaseSync } from "node:sqlite";
import { Queue } from "./queue.ts";
import {
  initializeReceiver,
  installationId,
  openReceiver,
  receiverStatus,
} from "./receiver_store.ts";
import { snapshotDigest } from "./snapshot.ts";

function check(condition: unknown) {
  if (!condition) throw Error("Unexpected database state");
}
function refused(fn: () => void) {
  try {
    fn();
  } catch {
    return;
  }
  throw Error("Expected startup refusal");
}
function fixture(run: (path: string) => void) {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" }),
    path = dir + "/steward.sqlite";
  try {
    run(path);
  } finally {
    for (const file of Deno.readDirSync(dir)) {
      if (file.isFile) Deno.removeSync(dir + "/" + file.name);
    }
    Deno.removeSync(dir);
  }
}
Deno.test("受信初期設定は欠落時の明示作成に限り、既存ファイル・別の設定を上書きしない", () =>
  fixture((path) => {
    for (
      const value of [
        undefined,
        "",
        "0",
        "-1",
        " 7",
        "7.0",
        "7e0",
        "0x7",
        "9007199254740992",
      ]
    ) refused(() => installationId(value));
    check(installationId("7") === 7);
    refused(() => openReceiver(path, 7).close());
    refused(() => initializeReceiver(path, 7, true));
    initializeReceiver(path, 7);
    const before = snapshotDigest(path);
    refused(() => initializeReceiver(path, 8));
    refused(() => initializeReceiver(path, 8, true));
    refused(() => openReceiver(path, 8).close());
    check(snapshotDigest(path) === before);
    refused(() => receiverStatus(path, 8));
    check(receiverStatus(path, 7).deliveries === 0);
    check(snapshotDigest(path) === before);
    openReceiver(path, 7).close();
  }));
Deno.test("旧受信台帳は明示的な引継ぎ後も同じ配信の再登録を拒否する", () =>
  fixture((path) => {
    const notice = {
      issue: 900001,
      delivery: "fixture",
      action: "opened" as const,
      state: "open" as const,
      assigned: false,
      updatedAt: "2026-12-01T00:00:00Z",
    };
    const old = new Queue(path);
    try {
      check(old.github.observe(notice));
    } finally {
      old.close();
    }
    const before = snapshotDigest(path);
    refused(() => openReceiver(path, 7).close());
    check(snapshotDigest(path) === before);
    initializeReceiver(path, 7, true);
    const q = openReceiver(path, 7);
    try {
      check(!q.github.observe(notice));
      check(q.github.get(notice.issue)?.revision === 1);
      check(!q.list().length && !q.outbox.pending().length);
    } finally {
      q.close();
    }
  }));
for (const table of ["deliveries", "github_intake", "operations", "jobs"]) {
  Deno.test(
    "受信台帳の欠落を空表で補わず起動を中止 " + table,
    () =>
      fixture((path) => {
        initializeReceiver(path, 7);
        const db = new DatabaseSync(path);
        try {
          db.exec("DROP TABLE " + table);
        } finally {
          db.close();
        }
        const before = snapshotDigest(path);
        refused(() => openReceiver(path, 7).close());
        check(snapshotDigest(path) === before);
      }),
  );
}
