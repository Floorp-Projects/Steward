import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import {
  initializeReceiver,
  installationId,
  openReceiver,
  receiverAudit,
  receiverCheckpoint,
  receiverDifferences,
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
Deno.test("復元時は同一設定・同件数でも別配信の台帳を拒否し、正しいコピーだけ再開", () =>
  fixture((path) => {
    initializeReceiver(path, 7);
    const other = path + ".other";
    Deno.copyFileSync(path, other);
    for (const file of [path, other]) {
      const q = openReceiver(file, 7);
      try {
        check(
          q.github.observe({
            issue: 900001,
            delivery: file === path ? "first" : "other",
            action: "opened",
            state: "open",
            assigned: false,
            updatedAt: "2026-12-01T00:00:00Z",
          }),
        );
      } finally {
        q.close();
      }
    }
    check(
      JSON.stringify(receiverStatus(path, 7)) ===
        JSON.stringify(receiverStatus(other, 7)),
    );
    const expected = receiverCheckpoint(path, 7),
      before = snapshotDigest(other);
    refused(() => openReceiver(other, 7, expected).close());
    check(snapshotDigest(other) === before);
    refused(() => receiverCheckpoint(path, 8));
    refused(() => openReceiver(path, 7, "").close());
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      Deno.writeTextFileSync(path + suffix, "");
      refused(() => openReceiver(path, 7, expected).close());
      Deno.removeSync(path + suffix);
    }
    check(snapshotDigest(path) === expected);
    Deno.copyFileSync(path, other);
    openReceiver(other, 7, expected).close();
    check(receiverStatus(other, 7).deliveries === 1);
  }));
Deno.test("独立配信一覧との照合は未着、確認不足、別案件、本文違いを行番号で報告し、台帳は変更しない", () =>
  fixture((path) => {
    initializeReceiver(path, 7);
    const db = new DatabaseSync(path);
    const digest = "a".repeat(64);
    try {
      for (const name of ["equal", "other", "body", "legacy", "unknown"]) {
        db.prepare("INSERT INTO deliveries VALUES(?,123)").run(name);
        if (name !== "legacy") {
          db.prepare("INSERT INTO webhook_receipts VALUES(?,?)").run(
            name,
            digest,
          );
        }
      }
    } finally {
      db.close();
    }
    const before = snapshotDigest(path);
    const row = { delivery: "equal", issue: 123, digest };
    const encode = (expected: unknown[], installation = 7) =>
      new TextEncoder().encode(
        JSON.stringify({ repo: REPO, installation, expected }),
      );
    const audit = (bytes: Uint8Array) => receiverAudit(path, 7, bytes);
    check(
      JSON.stringify(
        audit(
          encode([
            row,
            { ...row, delivery: "other", issue: 456 },
            { ...row, delivery: "body", digest: "0".repeat(64) },
            { ...row, delivery: "legacy" },
            { ...row, delivery: "unknown", digest: null },
            { ...row, delivery: "missing" },
          ]),
        ),
      ) ===
        JSON.stringify({
          matched: 1,
          idOnly: [4, 5],
          missing: [6],
          conflict: [2, 3],
        }),
    );
    for (
      const input of [
        encode([]),
        encode([row, row]),
        encode([row], 8),
        encode([{ ...row, digest: "bad" }]),
        encode([{ ...row, body: "discard" }]),
        new Uint8Array(262145),
      ]
    ) refused(() => audit(input));
    check(snapshotDigest(path) === before);
    const old = new DatabaseSync(path);
    try {
      old.exec("DROP TABLE webhook_receipts");
    } finally {
      old.close();
    }
    const legacy = snapshotDigest(path);
    check(audit(encode([row])).idOnly[0] === 1);
    check(snapshotDigest(path) === legacy);
  }));
Deno.test("受信専用の復元は独立した全件一覧と双方一致した場合のみ再開する", () =>
  fixture((path) => {
    initializeReceiver(path, 7);
    const db = new DatabaseSync(path);
    const digest = "a".repeat(64);
    const count = 1100;
    const rows = Array.from(
      { length: count },
      (_, n) => ({
        delivery: "id-" + String(n).padStart(4, "0"),
        issue: n + 1,
        digest,
      }),
    );
    try {
      db.exec("BEGIN");
      const add = db.prepare("INSERT INTO deliveries VALUES(?,?)");
      const record = db.prepare("INSERT INTO webhook_receipts VALUES(?,?)");
      for (const row of rows) {
        add.run(row.delivery, row.issue);
        record.run(row.delivery, digest);
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const current = receiverCheckpoint(path, 7);
    const header = { repo: REPO, installation: 7, count };
    const encode = (data: unknown[], h = header) =>
      [h, ...data].map((r) => JSON.stringify(r)).join("\r\n");
    function* chunks(text: string, size = 4096) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += size) {
        yield bytes.subarray(i, i + size);
      }
    }
    const open = (input: string) =>
      openReceiver(path, 7, current, chunks(input)).close();
    const compare = (text: string) =>
      receiverDifferences(path, 7, current, chunks(text, 17));
    const changed = structuredClone(rows);
    changed[0].delivery = "early";
    changed[2].issue++;
    changed[3].digest = "b".repeat(64);
    changed[1099].delivery = "late";
    const comparison = compare(encode(changed));
    check(
      comparison.matched === 1096 && comparison.senderOnly === 2 &&
        comparison.receiverOnly === 2 && comparison.conflict === 2 &&
        comparison.firstSenderOnly === 1 &&
        comparison.firstReceiverOnly === 1 &&
        comparison.firstConflict === 3,
    );
    refused(() => open(encode(changed)));
    refused(() => compare(encode(changed.slice(0, -1))));
    refused(() => compare(encode([...changed, changed[0]])));
    refused(() => compare(encode(changed.reverse())));
    refused(() => receiverDifferences(path, 7, "wrong", chunks(encode(rows))));
    check(compare(encode(rows)).matched === count);
    const shorter = compare(
      encode(rows.slice(2), { ...header, count: count - 2 }),
    );
    check(
      shorter.receiverOnly === 2 && shorter.senderOnly === 0 &&
        shorter.matched === count - 2,
    );
    const longer = compare(
      encode([...rows, { ...rows[0], delivery: "tail" }], {
        ...header,
        count: count + 1,
      }),
    );
    check(
      longer.senderOnly === 1 && longer.firstSenderOnly === count + 1 &&
        longer.receiverOnly === 0,
    );
    const rest = rows.slice(1);
    for (
      const invalid of [
        "",
        encode([], { ...header, count: 0 }),
        encode(rest, { ...header, count: rest.length }),
        encode(rows.slice(0, -1)),
        encode([...rows, rows[0]]),
        encode(rows, { ...header, installation: 8 }),
        encode([rest[0], ...rest]),
        encode([...rows].reverse()),
        encode([{ ...rows[0], digest: null }, ...rest]),
        encode([{ ...rows[0], digest: "b".repeat(64) }, ...rest]),
        encode([{ ...rows[0], issue: 2 }, ...rest]),
        encode([{ ...rows[0], delivery: "id-0000a" }, ...rest]),
        encode(rows) + "\n\n",
        " ".repeat(1025) + encode(rows),
        encode(rows).replace('"count":', '"count":1,"count":'),
      ]
    ) refused(() => open(invalid));
    refused(() =>
      openReceiver(path, 7, undefined, chunks(encode(rows))).close()
    );
    check(snapshotDigest(path) === current);
    openReceiver(path, 7, current, chunks(encode(rows) + "\n", 1)).close();
    check(receiverStatus(path, 7).deliveries === count);
    const extras = new DatabaseSync(path);
    try {
      extras.prepare("INSERT INTO webhook_receipts VALUES(NULL,?)").run(digest);
    } finally {
      extras.close();
    }
    const damaged = receiverCheckpoint(path, 7);
    refused(() => openReceiver(path, 7, damaged, chunks(encode(rows))).close());
    refused(() => receiverDifferences(path, 7, damaged, chunks(encode(rows))));
    check(snapshotDigest(path) === damaged);
  }));
