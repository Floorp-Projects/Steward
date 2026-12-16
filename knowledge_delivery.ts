import { createHash } from "node:crypto";
import {
  type AsyncAdapter,
  BeforeDispatch,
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
import { type RemoteVersion, sameVersion } from "./tracking_ledger.ts";
import { type OpeningReader, verifyOpening } from "./github_content.ts";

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
export function contributors(ledger: KnowledgeLedger, op: Readonly<Operation>) {
  return ledger.issues(digestOf(describe(op).feature));
}
function wikiScope(site: CloudSite) {
  return digestOf(
    JSON.stringify([
      site.origin,
      site.spaceId,
      site.parentId,
      site.accountId,
      ...(site.cloudId ? [site.cloudId] : []),
    ]),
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

export function verifyKnowledgeStep(
  op: Readonly<Operation>,
  intent: KnowledgeIntent,
  prior: RemoteVersion | undefined,
  result?: RemoteVersion,
) {
  const note = describe(op);
  ensure(
    intent.key === note.key && intent.serial === op.id &&
      intent.issue === op.issue &&
      intent.knowledgeId === note.knowledgeId &&
      intent.featureHash === digestOf(note.feature) &&
      intent.fingerprint ===
        digestOf(JSON.stringify([intent.scope, note.key, op.payload])) &&
      /^sha256:[a-f0-9]{64}$/.test(intent.approvedDigest) &&
      /^[a-f0-9]{64}$/.test(intent.expectedBodyHash) &&
      (prior
        ? intent.prior && sameVersion(prior, intent.prior)
        : !intent.prior),
  );
  if (result) {
    ensure(
      result.id === result.key && /^[1-9]\d*$/.test(result.id) &&
        (!prior || result.id === prior.id) &&
        result.version === (prior?.version ?? 0) + 1 &&
        result.bodyHash === intent.expectedBodyHash &&
        result.receipt === "confluence/" + result.id + "/" + result.version,
    );
  }
}

// A Confluence PUT republishes every previous entry. Reconstruct the
// reviewed prefix and reject a missing, edited or no longer approved source.
export function knowledgePrefix(
  q: Queue,
  ledger: KnowledgeLedger,
  op: Readonly<Operation>,
  options: Pick<KnowledgeOptions, "site" | "reviewed">,
) {
  const source = q.knowledgeSource(op.id);
  ensure(
    source && source.withdrawn === 0 && source.receipt === null &&
      source.op.payload === op.payload && source.op.issue === op.issue,
  );
  const scope = wikiScope(options.site),
    { feature, knowledgeId } = describe(op);
  const issues = new Set<number>();
  const prefix = createHash("sha256");
  let prior: RemoteVersion | undefined;
  let previous = 0;
  for (const { intent, result } of ledger.entries(digestOf(feature))) {
    const original = q.knowledgeSource(intent.serial);
    ensure(
      original && original.withdrawn === 0 && result &&
        intent.knowledgeId > previous && intent.knowledgeId < knowledgeId &&
        intent.serial < op.id &&
        original.receipt === result.receipt && intent.scope === scope,
    );
    verifyKnowledgeStep(original.op, intent, prior, result);
    const approval = options.reviewed(intent.serial);
    ensure(approval);
    const preview = previewKnowledge(original.op, options.site, approval);
    ensure(
      preview.digest === approval.approvedDigest &&
        preview.digest === intent.approvedDigest,
    );
    prefix.update(preview.entry);
    ensure(prefix.copy().digest("hex") === result.bodyHash);
    prior = result;
    previous = intent.knowledgeId;
    issues.add(intent.issue);
  }
  ensure(q.priorNoteCount(feature, knowledgeId) === (prior?.version ?? 0));
  return [...issues].map((issue) => ({ issue, proof: q.openingProof(issue) }));
}

export function retainedChecks(
  q: Queue,
  ledger: KnowledgeLedger,
  options: KnowledgeOptions,
  op: Operation,
  read: OpeningReader | undefined,
  signal: AbortSignal,
) {
  const mode = q.modeRevision();
  const sources = contributors(ledger, op).filter(
    (issue) => issue !== op.issue,
  ).map((issue) => ({ issue, proof: q.openingProof(issue) }));
  const active = () =>
    !signal.aborted && q.modeRevision() === mode && q.mode() !== "emergency";
  const current = () =>
    active() &&
    sources.every(({ issue, proof }) =>
      options.canRetain(issue) && q.openingProof(issue)?.id === proof?.id
    );
  const verify = async () => {
    for (const { issue, proof } of sources) {
      if (
        !active() || !options.canRetain(issue) ||
        (proof && !await verifyOpening(q, proof, read, signal))
      ) return false;
    }
    return current();
  };
  return { verify, current };
}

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
  retention?: (op: Operation) => ReturnType<typeof retainedChecks>,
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
      intent.prior ? hint : ledger.creations.get(intent.key, hint),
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
      verifyKnowledgeStep(
        input,
        step.intent,
        ledger.preceding(step.intent),
        step.result,
      );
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
        const guard = retention?.(op);
        if (guard && !await guard.verify()) throw new BeforeDispatch();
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
        if (guard && !await guard.verify()) throw new BeforeDispatch();
        if (recheck) await recheck();
        // The ledger may have waited for another writer. Recheck the whole
        // retained prefix and the exact approved projection under its lock.
        ensure(ledger.begin(intent, () => {
          try {
            ensure(approved(ledger, op, context).digest === preview.digest);
            ensure(
              canWrite({ ...op }, !prior) === true &&
                (!guard || guard.current()),
            );
          } catch {
            throw new BeforeDispatch("Knowledge authorization changed");
          }
        }));
      } catch (error) {
        if (ledger.get(key)) throw Error("Knowledge reconciliation required");
        if (error instanceof BeforeDispatch) throw error;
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
