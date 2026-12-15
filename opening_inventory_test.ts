import { DatabaseSync } from "node:sqlite";
import { REPO } from "./queue.ts";
import {
  initializeReceiver,
  openReceiver,
  receiverCheckpoint,
} from "./receiver_store.ts";
import { snapshotDigest } from "./snapshot_digest.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected reviewed inventory");
}
Deno.test("分類保留と配信の独立した控えを同一の停止コピーに照合し、件数一致だけでは再開しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/queue";
  try {
    initializeReceiver(path, 7);
    const base = { repo: REPO, installation: 7 };
    const q = openReceiver(path, 7);
    const deliveries = [];
    const holds: Record<string, unknown>[] = [];
    const authority = "synthetic-review";
    const digest = "f".repeat(64);
    try {
      for (
        const [index, phase] of ["checking", "manual", "security"].entries()
      ) {
        const issue = index + 1, delivery = "synthetic-" + issue;
        const updatedAt = "2026-12-10T00:00:00Z",
          assigned = false,
          author = "User";
        const row = {
          issue,
          assigned,
          updatedAt,
          revision: 1,
          author,
        } as const;
        q.github.observe({ ...row, action: "opened", state: "open", delivery });
        deliveries.push({ issue, delivery, digest });
        const claims = q.github.openingClaims, mode = q.modeRevision();
        const id = claims.reserve(row, authority, mode, Date.now() + 60000);
        check(id);
        const ref = claims.begin(row, id, mode);
        check(ref);
        if (phase === "manual") {
          holds.push({ issue, revision: 1, phase, ...ref });
          check(claims.deferToOperator(ref));
        } else {
          const proof = { record: 457, contentDigest: "sha256:" + digest };
          holds.push({
            ...row,
            phase,
            ...ref,
            authority,
            ...(phase === "security" ? proof : {}),
          });
          if (phase === "security") {
            check(
              claims.settle(ref, { ...proof, authority, verdict: "security" }),
            );
          }
        }
      }
    } finally {
      q.close();
    }
    const db = new DatabaseSync(path);
    try {
      for (const row of deliveries) {
        db.prepare("INSERT INTO webhook_receipts VALUES(?,?)").run(
          row.delivery,
          digest,
        );
      }
    } finally {
      db.close();
    }
    const saved = snapshotDigest(path);
    const header = { ...base, holds: 3 },
      tail = [{ ...base, count: 3 }, ...deliveries];
    const encode = (items: unknown[]) =>
      new TextEncoder().encode(
        items.map((x) => JSON.stringify(x)).join("\r\n"),
      );
    const valid = encode([header, ...holds, ...tail]);
    const fragments = function* () {
      for (const byte of valid) yield Uint8Array.of(byte);
    };
    check(receiverCheckpoint(path, 7, saved, fragments(), true) === saved);
    const [a, b, c] = holds;
    for (
      const invalid of [
        tail,
        [header, ...holds],
        [{ ...header, installation: 8 }, ...holds, ...tail],
        [{ ...header, holds: 0 }, ...tail],
        [header, b, a, c, ...tail],
        [header, a, a, c, ...tail],
        [header, a, b, c, ...tail, {}],
        [header, a, b, c, ...tail.slice(0, -1)],
        [header, a, b, c, ...tail.slice(0, -1), { ...deliveries[2], issue: 1 }],
        ...[
          { step: 2 },
          { revision: 2 },
          { assigned: true },
          { author: "Bot" },
          { authority: "other" },
          { phase: "manual" },
          { note: "private" },
        ].map((delta) => [header, { ...a, ...delta }, b, c, ...tail]),
        [header, a, { ...b, reservation: crypto.randomUUID() }, c, ...tail],
        [header, a, b, { ...c, record: 458 }, ...tail],
        [
          header,
          a,
          b,
          { ...c, contentDigest: "sha256:" + "e".repeat(64) },
          ...tail,
        ],
      ]
    ) {
      let rejected = false;
      try {
        openReceiver(path, 7, saved, [encode(invalid)], true).close();
      } catch (error) {
        check(
          error instanceof Error &&
            error.message === "Receiver inventory check failed",
        );
        rejected = true;
      }
      check(rejected);
    }
    check(snapshotDigest(path) === saved);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
