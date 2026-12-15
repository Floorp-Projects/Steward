import { DatabaseSync } from "node:sqlite";
import {
  initializeReceiver,
  openReceiver,
  receiverCheckpoint,
} from "./receiver_store.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { deferOpening } from "./testing/manual_intake.ts";
import { runReview } from "./review_intake.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected opening guard result");
}
function refused(fn: () => void) {
  try {
    fn();
  } catch {
    return;
  }
  throw Error("Expected recovery refusal");
}
async function fixture(run: (path: string) => Promise<void> | void) {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/copy";
  try {
    initializeReceiver(path, 7);
    const q = openReceiver(path, 7);
    try {
      const template = deferOpening(q, 501);
      for (const issue of [502, 503]) {
        const row = { ...template, issue, delivery: "synthetic-" + issue };
        q.github.observe(row);
        const claims = q.github.openingClaims;
        const subject = { ...row, revision: 1, author: "User" as const };
        const mode = q.modeRevision();
        const id = claims.reserve(
          subject,
          "synthetic-authority",
          mode,
          Date.now() + 60000,
        );
        const ref = id && claims.begin(subject, id, mode);
        check(ref);
        if (issue === 503) {
          check(
            claims.settle(ref, {
              authority: "synthetic-authority",
              record: 781,
              contentDigest: "sha256:" + "c".repeat(64),
              verdict: "security",
            }),
          );
        }
        q.github.observe({
          ...row,
          delivery: "edit-" + issue,
          action: "edited",
        });
      }
    } finally {
      q.close();
    }
    await run(path);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}
Deno.test("保留中の分類記録が欠けたコピーを空の台帳で再開しない", () =>
  fixture(async (path) => {
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE github_opening_claims");
    } finally {
      db.close();
    }
    const hash = snapshotDigest(path);
    refused(() => openReceiver(path, 7).close());
    check(snapshotDigest(path) === hash);
    check(!inspectSnapshot(path, hash));
    refused(() => receiverCheckpoint(path, 7, hash));
    check(!(await runReview(["list-manual"], path, () => 7)).ok);
  }));
Deno.test("台帳の片側の欠落・同件数の入替・受付版の巻き戻しを復元前に拒否する", () =>
  fixture(async (path) => {
    const saved = snapshotDigest(path);
    const summary = inspectSnapshot(path, saved);
    check(
      summary?.openingGuards?.checking === 1 &&
        summary.openingGuards.manual === 1 &&
        summary.openingGuards.restricted === 1 && !summary.releaseAllowed,
    );
    check(!JSON.stringify(summary.openingGuards).includes("synthetic"));
    const copy = path + ".candidate";
    for (
      const sql of [
        "DELETE FROM github_opening_claims WHERE issue=502",
        "DELETE FROM github_opening_manual",
        "UPDATE github_opening_claims SET step=2 WHERE issue=502",
        "UPDATE github_opening_claims SET authority='different' WHERE issue=502",
        "UPDATE github_opening_claims SET record=782 WHERE issue=503",
        "UPDATE github_opening_manual SET reservation='different'",
        "UPDATE github_intake SET revision=0 WHERE issue=502",
        "UPDATE github_intake SET pending=0 WHERE issue=501",
        "DELETE FROM github_opening_guards WHERE issue=503",
        "DROP TABLE github_opening_manual",
        "DROP TABLE github_opening_guards",
      ]
    ) {
      Deno.copyFileSync(path, copy);
      const db = new DatabaseSync(copy);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      const hash = snapshotDigest(copy);
      check(!inspectSnapshot(copy, hash));
      refused(() => receiverCheckpoint(copy, 7, hash));
      refused(() => openReceiver(copy, 7).close());
      check(!(await runReview(["list-manual"], copy, () => 7)).ok);
      check(snapshotDigest(copy) === hash);
    }
    check(snapshotDigest(path) === saved);
  }));

Deno.test("旧版の保留を一度だけ引き継ぎ、期限切れ・再起動で解除せず手動隔離で照合記録も閉じる", () =>
  fixture(async (path) => {
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "DROP TABLE github_opening_guards; DROP INDEX github_opening_manual_reservations; UPDATE github_opening_claims SET expires=0",
      );
    } finally {
      db.close();
    }
    check(inspectSnapshot(path, snapshotDigest(path))?.openingGuards === null);
    for (let i = 0; i < 2; i++) {
      const q = openReceiver(path, 7);
      try {
        check(q.github.manualIntakeCount() === 1);
        check(q.github.openingClaims.get(502)?.phase === "checking");
        check(q.github.openingClaims.get(503)?.phase === "security");
        check(
          q.github.confirm(502, 2, "normal") === "stale" && !q.claimCandidate(),
        );
        check(!q.outbox.pending().length);
      } finally {
        q.close();
      }
      const state = inspectSnapshot(path, snapshotDigest(path))?.openingGuards;
      check(
        state?.manual === 1 && state.checking === 1 && state.restricted === 1,
      );
    }
    for (const issue of [501, 502, 503]) {
      const result = await runReview(
        ["quarantine", String(issue), issue === 501 ? "1" : "2"],
        path,
        () => 7,
      );
      check(result.ok);
    }
    const final = inspectSnapshot(path, snapshotDigest(path))?.openingGuards;
    check(
      final?.checking === 0 && final.restricted === 0 && final.manual === 0,
    );
  }));
Deno.test("保留の削除や更新が保存できなければ手動判断と照合をまとめて取り消す", () =>
  fixture((path) => {
    const q = openReceiver(path, 7);
    const db = new DatabaseSync(path);
    try {
      for (
        const [table, issue, rev] of [["github_opening_manual", 501, 1], [
          "github_opening_claims",
          502,
          2,
        ], ["github_opening_guards", 503, 2]] as const
      ) {
        db.exec(
          "CREATE TRIGGER skip_removal BEFORE DELETE ON " + table +
            " BEGIN SELECT RAISE(IGNORE); END",
        );
        refused(() => q.github.confirm(issue, rev, "security"));
        db.exec("DROP TRIGGER skip_removal");
        check(!q.get(issue) && q.github.get(issue)?.revision === rev);
      }
      const prior = q.github.openingClaims.get(502);
      check(prior?.phase === "checking");
      db.exec(
        "CREATE TRIGGER skip_hold BEFORE INSERT ON github_opening_guards BEGIN SELECT RAISE(IGNORE); END",
      );
      refused(() => q.github.openingClaims.deferToOperator(prior));
      db.exec("DROP TRIGGER skip_hold");
      check(
        q.github.openingClaims.get(502)?.phase === "checking" &&
          q.github.manualIntakeCount() === 1,
      );
      check(!q.audits().length && !q.outbox.pending().length);
    } finally {
      db.close();
      q.close();
    }
    const summary = inspectSnapshot(path, snapshotDigest(path))?.openingGuards;
    check(
      summary?.checking === 1 && summary.manual === 1 &&
        summary.restricted === 1,
    );
  }));
