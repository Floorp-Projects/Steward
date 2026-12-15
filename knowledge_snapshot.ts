import { validCreationHints } from "./creation_hint.ts";
import type { DatabaseSync } from "node:sqlite";
import { type Copy, inspectPair } from "./snapshot.ts";
import { knowledgeSource } from "./knowledge_source.ts";
import { knowledgeStep } from "./knowledge_ledger.ts";
import { verifyKnowledgeStep } from "./knowledge_delivery.ts";
import type { RemoteVersion } from "./tracking_ledger.ts";

// Walk the queue's feature history, including never-attempted notes. A gap
// blocks later entries of the same feature, even from a different issue.
function compare(q: DatabaseSync, ledger: DatabaseSync) {
  if (!validCreationHints(ledger, "knowledge_steps")) return null;
  const records = q.prepare(
    `SELECT id FROM operations WHERE target='confluence' AND event='knowledge'
    ORDER BY json_extract(payload,'$.feature'),id`,
  );
  const get = ledger.prepare("SELECT * FROM knowledge_steps WHERE serial=?");
  const pages = new Set<string>();
  let feature: string | undefined,
    previous = 0,
    prior: RemoteVersion | undefined,
    scope: string | undefined;
  let confirmed = 0,
    awaitingAck = 0,
    uncertain = 0,
    queued = 0,
    withdrawn = 0,
    features = 0,
    blocked = false;
  for (const row of records.iterate()) {
    const source = knowledgeSource(q, Number(row.id));
    if (!source || (source.withdrawn !== 0 && source.withdrawn !== 1)) {
      return null;
    }
    const { op, receipt, error } = source;
    const note = JSON.parse(op.payload);
    if (
      typeof note.feature !== "string" || !note.feature.trim() ||
      !Number.isSafeInteger(note.knowledgeId) || note.knowledgeId < 1
    ) return null;
    if (note.feature !== feature) {
      features++;
      feature = note.feature;
      prior = undefined;
      previous = 0;
      blocked = false;
    }
    if (note.knowledgeId <= previous) return null;
    previous = note.knowledgeId;
    const saved = get.get(op.id);
    if (!saved) {
      if (
        receipt !== null ||
        !((op.tries === 0 && error === null) ||
          (op.tries > 0 && error === "not sent"))
      ) return null;
      if (source.withdrawn === 1) {
        withdrawn++;
        continue;
      }
      queued++;
      blocked = true;
      continue;
    }
    if (
      blocked || !(op.tries > 0) ||
      error !== (receipt === null ? "delivery uncertain" : null)
    ) return null;
    const { intent, result } = knowledgeStep(saved);
    scope ??= intent.scope;
    if (!/^[a-f0-9]{64}$/.test(scope) || scope !== intent.scope) return null;
    verifyKnowledgeStep(op, intent, prior, result);
    if (result && !prior) {
      if (pages.has(result.id)) return null;
      pages.add(result.id);
    }
    if (receipt === null) {
      blocked = true;
      if (result) awaitingAck++;
      else uncertain++;
    } else {
      if (!result || receipt !== result.receipt) return null;
      confirmed++;
      prior = result;
    }
  }
  const dispatched = confirmed + awaitingAck + uncertain,
    total = dispatched + queued + withdrawn;
  if (
    q.prepare("SELECT COUNT(*) AS n FROM knowledge").get()?.n !== total ||
    q.prepare("SELECT COUNT(*) AS n FROM history WHERE event='knowledge'").get()
        ?.n !== total ||
    ledger.prepare("SELECT COUNT(*) AS n FROM knowledge_steps").get()?.n !==
      dispatched
  ) return null;
  return {
    releaseAllowed: false as const,
    features,
    queued,
    withdrawn,
    confirmed,
    awaitingAck,
    uncertain,
  };
}

export function inspectKnowledge(queue: Copy, ledger: Copy) {
  return inspectPair(queue, ledger, compare);
}
if (import.meta.main) {
  const [path, digest, ledger, hash] = Deno.args;
  const result = Deno.args.length === 4
    ? await inspectKnowledge({ path, digest }, { path: ledger, digest: hash })
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error(
      "Knowledge snapshots unverified. Keep page delivery stopped.",
    );
    Deno.exitCode = 1;
  }
}
