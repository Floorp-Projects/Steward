import { DatabaseSync } from "node:sqlite";
import { compareInventory, requireInventory } from "./receiver_audit.ts";
import { REPO } from "./queue.ts";

Deno.test("受信照合の診断と復元判定は全1280通りで集合差と一致する", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE deliveries(id TEXT PRIMARY KEY,issue INTEGER);CREATE TABLE webhook_receipts(delivery TEXT PRIMARY KEY,digest TEXT)",
    );
    // Include both sides of the ASCII underscore to catch locale-dependent ordering.
    const ids = ["A", "Z", "_", "a"];
    const digest = "a".repeat(64);
    const add = db.prepare("INSERT INTO deliveries VALUES(?,1)");
    const record = db.prepare("INSERT INTO webhook_receipts VALUES(?,?)");
    const position = (list: string[], subset: string[]) =>
      subset.length ? list.indexOf(subset[0]) + 1 : null;
    const encoder = new TextEncoder();
    for (let mask = 0; mask < 2 ** ids.length; mask++) {
      db.exec("DELETE FROM deliveries; DELETE FROM webhook_receipts");
      const saved = ids.filter((_, i) => mask & (1 << i));
      for (const id of saved.toReversed()) {
        add.run(id);
        record.run(id, digest);
      }
      // Per ID the sender may omit, agree, or reference another issue.
      // Empty sender inventories are invalid and tested separately.
      for (let k = 1; k < 3 ** ids.length; k++) {
        const state = (id: string) => Math.floor(k / 3 ** ids.indexOf(id)) % 3;
        const sent = ids.filter((id) => state(id));
        const data = [
          { repo: REPO, installation: 7, count: sent.length },
          ...sent.map((delivery) => ({
            delivery,
            issue: state(delivery),
            digest,
          })),
        ];
        const bytes = [
          encoder.encode(data.map((i) => JSON.stringify(i)).join("\n")),
        ];
        const actual = compareInventory(db, 7, bytes);
        const missing = sent.filter((id) => !saved.includes(id)),
          extra = saved.filter((id) => !sent.includes(id)),
          conflicts = sent.filter((id) =>
            saved.includes(id) && state(id) === 2
          );
        const expected = {
          matched: sent.length - missing.length - conflicts.length,
          senderOnly: missing.length,
          receiverOnly: extra.length,
          conflict: conflicts.length,
          firstSenderOnly: position(sent, missing),
          firstReceiverOnly: position(saved, extra),
          firstConflict: position(sent, conflicts),
        };
        let pass = true;
        try {
          requireInventory(db, 7, bytes);
        } catch {
          pass = false;
        }
        if (
          (Object.keys(expected) as (keyof typeof expected)[]).some((key) =>
            actual[key] !== expected[key]
          ) || pass !== (missing.length + extra.length + conflicts.length === 0)
        ) throw Error(`Inventory disagreement for sets ${mask}/${k}`);
      }
    }
  } finally {
    db.close();
  }
});
