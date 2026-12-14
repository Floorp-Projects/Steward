import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { snapshot } from "./controls.ts";
import { DatabaseSync } from "node:sqlite";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Private referral mismatch");
}
Deno.test("非公開引き継ぎは旧保留・手動分類を拾い、本人受領の照合だけで一度確定し公開しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "DROP TRIGGER private_insert; DROP TRIGGER private_update; DROP TABLE private_referrals",
      );
    } finally {
      db.close();
    }
    check(q.receive(opened(81721), true, undefined, "security"));
    q.close();
    q = new Queue(path);
    check(q.intake(81722, "manual", false) && q.classify(81722, "security"));
    check(q.receive(opened(81723), true, undefined, "assigned"));
    const ledger = q.github.referrals;
    check(ledger.pending().length === 2);
    const [first] = ledger.pending(1), [second] = ledger.pending(1, first.id);
    check(
      first.issue === 81721 && second.issue === 81722 &&
        first.reference !== second.reference,
    );
    const authority = "fixture-private",
      accepted = {
        ...first,
        authority,
        outcome: "accepted" as const,
        record: 21,
        recipient: 72,
      };
    for (
      const proof of [
        null,
        { ...accepted, authority: "other" },
        { ...accepted, id: second.id },
        { ...accepted, issue: second.issue },
        { ...accepted, reference: second.reference },
        { ...accepted, record: 0 },
        { ...accepted, recipient: 0 },
      ]
    ) {
      check(!ledger.reconcile(first.id, { authority, lookup: () => proof }));
    }
    let interrupted = false;
    try {
      ledger.reconcile(first.id, {
        authority,
        lookup: () => {
          throw Error("offline");
        },
      });
    } catch {
      interrupted = true;
    }
    check(interrupted && ledger.pending().length === 2);
    const peer = new Queue(path);
    try {
      check(
        !ledger.reconcile(first.id, {
          authority,
          lookup: (ref) => {
            check(ref === first.reference);
            check(
              peer.github.referrals.reconcile(first.id, {
                authority,
                lookup: () => accepted,
              }),
            );
            return { ...accepted, record: 22 };
          },
        }),
      );
      check(
        !ledger.reconcile(second.id, {
          authority,
          lookup: () => ({ ...accepted, ...second }),
        }),
      );
    } finally {
      peer.close();
    }
    q.close();
    q = new Queue(path);
    check(q.github.referrals.receipt(first.issue)?.record === 21);
    check(
      q.github.referrals.pending().length === 1 &&
        q.github.referrals.pending()[0].reference === second.reference,
    );
    check(
      !q.github.referrals.reconcile(first.id, {
        authority,
        lookup: () => {
          throw Error("replayed");
        },
      }),
    );
    check(q.get(first.issue)?.hold === "security" && !q.claim());
    const visible = JSON.stringify([
      snapshot(q, { id: "fixture", grants: ["view", "decision"] }),
      q.outbox.pending(),
    ]);
    for (
      const value of [
        authority,
        first.reference,
        second.reference,
        String(first.issue),
        String(second.issue),
      ]
    ) check(!visible.includes(value));
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("旧版で回答の隔離が途切れた案件を再起動時に非公開の引き継ぎへ復元する", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const initial = new Queue(path);
  try {
    check(initial.receive(opened(8)));
    check(initial.receive(opened(9)));
  } finally {
    initial.close();
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`UPDATE jobs SET stage='blocked',hold='github-check';
 INSERT INTO github_intake(issue,revision,action,tracked,pending) VALUES(8,2,'answer',1,1),(9,2,'edited',1,1);`);
  } finally {
    db.close();
  }
  const q = new Queue(path);
  try {
    check(
      q.github.referrals.pending().length === 1 &&
        q.github.referrals.pending()[0].issue === 8,
    );
    check(q.get(8)?.hold === "security" && q.get(9)?.hold === "github-check");
    check(q.github.confirm(8, 2, "security") === "security");
    check(q.github.referrals.pending().length === 1);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
