import { timestamp } from "./github_time.ts";
import type { DatabaseSync } from "node:sqlite";
import { exactFields } from "./unique_json.ts";

// A private, independently retained list of unresolved requests. The
// receiver's internal guard comparison has already run in this transaction.
// Read only the declared prefix. The delivery inventory follows immediately.
export function requireOpeningInventory(
  db: DatabaseSync,
  repo: string,
  installation: number,
  input: Iterator<unknown>,
) {
  const header = input.next().value;
  if (
    !exactFields(header, ["repo", "installation", "holds"]) ||
    header.repo !== repo ||
    header.installation !== installation || typeof header.holds !== "number" ||
    !Number.isSafeInteger(header.holds) || header.holds < 0 ||
    db.prepare("SELECT count(*) AS n FROM github_opening_guards").get()?.n !==
      header.holds
  ) throw Error();
  let count = 0, previous = 0;
  for (
    const saved of db.prepare(`
 SELECT issue,revision,reservation,step,phase,authority,author,updatedAt,assigned,record,contentDigest
 FROM github_opening_claims WHERE phase IN ('checking','security')
 UNION ALL
 SELECT issue,revision,reservation,step,'manual',NULL,NULL,NULL,NULL,NULL,NULL FROM github_opening_manual
 ORDER BY issue`).iterate()
  ) {
    const fields = ["issue", "revision", "reservation", "step", "phase"];
    if (saved.phase !== "manual") {
      fields.push("authority", "author", "updatedAt", "assigned");
    }
    if (saved.phase === "security") fields.push("record", "contentDigest");
    const row = input.next().value;
    if (
      !exactFields(row, fields) || fields.some((key) =>
        row[key] !== (key === "assigned" ? saved.assigned === 1 : saved[key])
      ) ||
      typeof row.issue !== "number" || !Number.isSafeInteger(row.issue) ||
      row.issue <= previous ||
      typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) ||
      row.revision < 1 ||
      typeof row.reservation !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
        .test(row.reservation) ||
      (row.phase !== "manual" &&
        (typeof row.authority !== "string" ||
          !/^[\w.:-]{1,100}$/.test(row.authority) ||
          !timestamp(row.updatedAt) ||
          !["User", "Bot", "other"].includes(String(row.author)) ||
          (saved.assigned !== 0 && saved.assigned !== 1))) ||
      (row.phase === "security" &&
        (typeof row.record !== "number" || !Number.isSafeInteger(row.record) ||
          row.record <= 0 ||
          typeof row.contentDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(row.contentDigest))) ||
      (row.step !== 1 && row.step !== 2)
    ) {
      throw Error();
    }
    previous = row.issue;
    count++;
  }
  if (count !== header.holds) throw Error();
}
