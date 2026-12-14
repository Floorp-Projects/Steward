import type { DatabaseSync } from "node:sqlite";
import {
  type JiraIntent,
  type JiraReceipt,
  validOutcome,
  validTransition,
} from "./jira_workflow.ts";
import { type Copy, inspectPair } from "./snapshot.ts";
import {
  type Intent,
  investigationReceipt,
  type RemoteVersion,
  reservationDigest,
  sameVersion,
} from "./tracking_ledger.ts";

const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
function validReceipt(i: Intent, r: RemoteVersion) {
  const p = i.prior;
  if (
    !/^[1-9]\d*$/.test(r.id) || typeof r.id !== "string" ||
    !Number.isSafeInteger(r.version) || r.version < 1 ||
    (p && (r.id !== p.id || r.key !== p.key || r.version < p.version))
  ) return false;
  if (i.service === "jira") {
    return !i.investigation && typeof r.key === "string" && !!r.key &&
      r.bodyHash === (p?.bodyHash ?? i.expectedBodyHash) &&
      (p
        ? new RegExp("^jira/" + r.id + "/comment/[1-9]\\d*$").test(r.receipt)
        : r.receipt === "jira/" + r.id + "/issue/" + r.id);
  }
  return r.key === r.id && r.version === (p?.version ?? 0) + 1 &&
    r.bodyHash === i.expectedBodyHash &&
    (i.investigation
      ? !!p && r.receipt === investigationReceipt(i, r)
      : r.receipt === "confluence/" + r.id + "/" + r.version);
}

// Transition receipts are not progress receipts. Match each transition to
// its own historical revision and acknowledged progress, not today's stage.
function workflow(q: DatabaseSync, t: DatabaseSync, scope: string) {
  let pending = 0, transitioned = 0, rejected = 0;
  const progress = t.prepare(
    "SELECT result FROM tracking_steps WHERE operation=?",
  );
  for (
    const row of q.prepare(
      `SELECT w.*,o.receipt AS progress,o.payload,o.event AS cause,
     o.issue AS source,o.target,h.issue AS owner FROM jira_workflow_writes w
     LEFT JOIN operations o ON o.id=w.operation
     LEFT JOIN history h ON h.id=json_extract(w.intent,'$.revision')`,
    ).iterate()
  ) {
    const i: JiraIntent = JSON.parse(String(row.intent));
    if (
      !validTransition(i) || i.issue !== row.issue || row.owner !== i.issue ||
      row.source !== i.issue ||
      i.scope !== scope || i.scope !== row.scope || row.target !== "jira" ||
      row.cause === "tracking-link" ||
      row.operation !== i.operation || row.progress !== i.receipt ||
      JSON.parse(String(row.payload)).job.stage !== i.stage
    ) return null;
    const key = "Floorp/jira/" + i.issue + "/" + i.operation;
    const step = progress.get(key);
    if (
      !step?.result ||
      i.dispatch !== "Floorp/jira-transition/" + i.issue + "/" + i.operation
    ) return null;
    const task: RemoteVersion = JSON.parse(String(step.result));
    if (
      task.id !== i.task || task.key !== i.key || task.receipt !== i.receipt
    ) return null;
    if (row.receipt === null) {
      if (row.event !== null) return null;
      pending++;
      continue;
    }
    const r: Omit<JiraReceipt, "intent"> = JSON.parse(String(row.receipt));
    if (r.event !== row.event || !validOutcome(i, r)) return null;
    if (r.kind === "fenced-absent") rejected++;
    else transitioned++;
  }
  return { pending, transitioned, rejected };
}

// Detached issue tracking copies only. Knowledge pages have a separate
// ledger. An unmatched dispatch is never proof of absence.
function compare(q: DatabaseSync, t: DatabaseSync) {
  const find = q.prepare("SELECT * FROM operations WHERE id=?");
  const touched = Number(
    q.prepare(`SELECT count(*) AS n FROM operations
    WHERE target IN ('jira','confluence') AND event IS NOT 'knowledge'
    AND (receipt IS NOT NULL OR (tries>0 AND error IS NOT 'not sent'))`).get()
      ?.n,
  );
  const identities = new Map<string, number>(), receipts = new Set<string>();
  let prior: RemoteVersion | undefined, stream = "", scope = "";
  let confirmed = 0, awaitingAck = 0, uncertain = 0;
  for (
    const row of t.prepare(
      "SELECT * FROM tracking_steps ORDER BY service,issue,serial",
    ).iterate()
  ) {
    const i: Intent = JSON.parse(String(row.intent));
    const op = find.get(row.serial);
    const key = "Floorp/" + i.service + "/" + i.issue + "/" + i.serial;
    if (
      !op || !["jira", "confluence"].includes(i.service) ||
      i.issue !== row.issue || i.service !== row.service ||
      i.serial !== row.serial || key !== row.operation || key !== i.key ||
      op.issue !== i.issue || op.target !== i.service ||
      op.event === "knowledge" || typeof op.event !== "string" ||
      typeof op.payload !== "string" ||
      !hash(i.scope) || !hash(i.fingerprint) || !hash(i.expectedBodyHash) ||
      i.reservation !==
        reservationDigest(i, op.event, op.payload) ||
      !(Number(op.tries) > 0) ||
      op.error !== (op.receipt === null ? "delivery uncertain" : null)
    ) return null;
    scope ||= i.scope;
    if (scope !== i.scope) return null;
    const group = i.service + "/" + i.issue;
    if (group !== stream) {
      if (i.prior || !["opened", "backlog"].includes(op.event)) return null;
      stream = group;
    } else if (!prior || !i.prior || !sameVersion(prior, i.prior)) return null;
    if (row.result === null) {
      if (op.receipt !== null) return null;
      uncertain++;
      prior = undefined;
      continue;
    }
    const r: RemoteVersion = JSON.parse(String(row.result));
    const identity = i.service + "/" + r.id;
    if (
      !validReceipt(i, r) || receipts.has(r.receipt) ||
      (identities.has(identity) && identities.get(identity) !== i.issue)
    ) return null;
    identities.set(identity, i.issue);
    receipts.add(r.receipt);
    prior = r;
    if (op.receipt === null) {
      awaitingAck++;
      // A subsequent dispatch cannot start before the queue acknowledgement.
      prior = undefined;
    } else if (op.receipt === r.receipt) confirmed++;
    else return null;
  }
  if (touched !== confirmed + awaitingAck + uncertain) return null;
  const transitions = workflow(q, t, scope);
  if (!transitions) return null;
  return {
    releaseAllowed: false as const,
    confirmed,
    awaitingAck,
    uncertain,
    transitions,
  };
}
export function inspectTracking(queue: Copy, tracking: Copy) {
  return inspectPair(queue, tracking, compare);
}
if (import.meta.main) {
  const [path, digest, ledger, hash] = Deno.args;
  const result = Deno.args.length === 4
    ? await inspectTracking({ path, digest }, { path: ledger, digest: hash })
    : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Tracking snapshots unverified. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
