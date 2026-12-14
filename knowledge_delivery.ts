import { createHash } from "node:crypto";
import {
  type AsyncAdapter,
  type Lookup,
  NotSent,
  type Operation,
} from "./outbox.ts";
import { type Queue, REPO } from "./queue.ts";
import {
  type CloudSite,
  CloudTracking,
  ensure,
  type Transport,
} from "./tracking_cloud.ts";
import { type KnowledgeIntent, KnowledgeLedger } from "./knowledge_ledger.ts";

export { KnowledgeLedger };
export type KnowledgeProjection = {
  feature: string;
  source: string;
  summary: string;
  reviewer: string;
};
export type KnowledgeApproval = KnowledgeProjection & {
  approvedDigest: string;
};
export type KnowledgeOptions = {
  site: CloudSite;
  send: Transport;
  // Independent publication approval. Never treat a note's status or actor
  // label as authority to publish, even when the status is "approved".
  reviewed: (operationId: number) => KnowledgeApproval | null;
  canWrite: (op: Operation, creating: boolean) => boolean;
  // A PUT includes the complete prior page. Check each contributing case.
  canRetain: (issue: number) => boolean;
};

type Status = Parameters<Queue["note"]>[2];
const labels: Record<Status, string> = {
  hypothesis: "仮説",
  verified: "検証済み",
  approved: "承認済み",
  obsolete: "陳腐化",
  conflict: "矛盾",
};
function publicText(text: string, limit: number) {
  return typeof text === "string" && text.length > 0 && text.length <= limit &&
    text.trim() === text && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
}
function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(
    ">",
    "&gt;",
  );
}

function describe(op: Readonly<Operation>) {
  const data = JSON.parse(op.payload);
  ensure(
    op.event === "knowledge" && op.target === "confluence" &&
      Number.isSafeInteger(op.id) && op.id > 0 &&
      Number.isSafeInteger(op.issue) && op.issue > 0 &&
      data?.issue === op.issue && Number.isSafeInteger(data.knowledgeId) &&
      data.knowledgeId > 0 &&
      typeof data.status === "string" && Object.hasOwn(labels, data.status) &&
      publicText(data.feature, 200) && publicText(data.source, 2048) &&
      typeof data.actor === "string" && data.actor.trim() &&
      typeof data.summary === "string" && data.summary.trim(),
  );
  return {
    key: "Floorp/confluence/" + op.issue + "/" + op.id,
    knowledgeId: Number(data.knowledgeId),
    title: "Floorp Steward · " + data.feature,
    feature: String(data.feature),
    source: String(data.source),
    status: data.status as Status,
  };
}

// The outbox checks eligibility synchronously, before spending a retry. Use
// the same rendering and hashes at that boundary and at the final write.
function digestOf(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
function wikiScope(site: CloudSite) {
  return digestOf(
    JSON.stringify([site.origin, site.spaceId, site.parentId, site.accountId]),
  );
}

// Approve the exact append and its destination. Previous entries are kept
// byte-for-byte and checked against the last confirmed digest before each PUT.
export function previewKnowledge(
  op: Readonly<Operation>,
  site: CloudSite,
  projection: KnowledgeProjection,
) {
  const { title, key, feature, source, knowledgeId, status } = describe(op);
  ensure(
    projection.feature === feature && projection.source === source &&
      publicText(projection.summary, 10000) &&
      publicText(projection.reviewer, 120),
  );
  const entry = "<p><strong>" + labels[status] + "</strong> · " + REPO + " #" +
    op.issue + " · 知識 " + knowledgeId + "</p>" +
    "<p>" + escape(projection.summary) + "</p><p>出典 " + escape(source) +
    " · 掲載確認 " + escape(projection.reviewer) + " · " + key + "</p>";
  const digest = "sha256:" +
    digestOf(JSON.stringify([wikiScope(site), key, op.payload, title, entry]));
  return { digest, title, entry };
}

type ReviewContext = Pick<KnowledgeOptions, "site" | "reviewed" | "canRetain">;

function approved(
  ledger: KnowledgeLedger,
  op: Readonly<Operation>,
  context: ReviewContext,
) {
  const note = describe(op);
  const scope = wikiScope(context.site);
  const approval = context.reviewed(op.id);
  ensure(approval);
  const preview = previewKnowledge(op, context.site, approval);
  ensure(preview.digest === approval.approvedDigest);
  const featureHash = digestOf(note.feature);
  const last = ledger.head(featureHash);
  if (last) {
    ensure(
      last.result && last.intent.scope === scope &&
        last.intent.serial < op.id &&
        last.intent.knowledgeId < note.knowledgeId,
    );
  }
  ensure(
    context.canRetain(op.issue) === true &&
      ledger.issues(featureHash).every((issue) =>
        context.canRetain(issue) === true
      ),
  );
  return {
    ...preview,
    key: note.key,
    knowledgeId: note.knowledgeId,
    featureHash,
    scope,
    prior: last?.result,
  };
}

export function knowledgeReady(
  ledger: KnowledgeLedger,
  op: Readonly<Operation>,
  context: ReviewContext,
): boolean {
  try {
    approved(ledger, op, context);
    return true;
  } catch {
    return false;
  }
}

export function knowledgeDelivery(
  ledger: KnowledgeLedger,
  options: KnowledgeOptions,
): AsyncAdapter {
  const site = structuredClone(options.site);
  const { reviewed, canWrite, canRetain } = options;
  const cloud = new CloudTracking(site, options.send);
  const context = { site, reviewed, canRetain };
  const fingerprint = (key: string, op: Operation) =>
    digestOf(JSON.stringify([wikiScope(site), key, op.payload]));

  async function confirm(
    intent: KnowledgeIntent,
    title: string,
    hint?: string,
  ) {
    const remote = await cloud.confirmPage(
      title,
      intent.prior,
      intent.expectedBodyHash,
      hint,
    );
    ensure(ledger.confirm(intent, remote));
    return remote.receipt;
  }
  // Receipt checks need the original operation and ledger only. Withdrawing
  // approval after dispatch must neither hide a success nor start a new append.
  async function lookup(key: string, input: Operation): Promise<Lookup> {
    try {
      const { key: expected, title } = describe(input);
      ensure(expected === key);
      const step = ledger.get(key);
      ensure(step?.intent.fingerprint === fingerprint(key, input));
      return {
        kind: "confirmed",
        receipt: step.result?.receipt ?? await confirm(step.intent, title),
      };
    } catch {
      return { kind: "unknown" };
    }
  }
  return {
    lookup,
    async apply(key, input, recheck) {
      const op = { ...input };
      if (ledger.get(key)) {
        const known = await lookup(key, op);
        if (known.kind === "confirmed") return known.receipt;
        throw Error("Knowledge reconciliation required");
      }
      let write, intent: KnowledgeIntent, title: string;
      try {
        const preview = approved(ledger, op, context);
        const { featureHash, knowledgeId, scope, prior } = preview;
        ensure(preview.key === key && canWrite({ ...op }, !prior) === true);
        title = preview.title;
        write = await cloud.preparePage(title, preview.entry, prior);
        intent = {
          key,
          serial: op.id,
          issue: op.issue,
          knowledgeId,
          featureHash,
          scope,
          fingerprint: fingerprint(key, op),
          approvedDigest: preview.digest,
          prior,
          expectedBodyHash: digestOf(write.expected),
        };
        if (recheck) await recheck();
        ensure(
          approved(ledger, op, context).digest === preview.digest &&
            canWrite({ ...op }, !prior) === true,
        );
        ensure(ledger.begin(intent));
      } catch {
        if (ledger.get(key)) throw Error("Knowledge reconciliation required");
        throw new NotSent("Knowledge withheld");
      }
      // Once recorded, even a transport throwing NotSent can mean the body
      // reached Confluence. No retry is permitted without a definitive receipt.
      try {
        const hint = await cloud.write(write);
        return await confirm(intent, title, hint);
      } catch {
        throw Error("Knowledge reconciliation required");
      }
    },
  };
}
