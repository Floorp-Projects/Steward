import { createHash } from "node:crypto";
import { approvedPriority, type PriorityPolicy } from "./tracking_priority.ts";
import {
  type AsyncAdapter,
  BeforeDispatch,
  type Lookup,
  NotSent,
  type Operation,
  type Outbox,
} from "./outbox.ts";
import { REPO, type Stage } from "./queue.ts";
import {
  type CloudSite,
  CloudTracking,
  ensure,
  hash,
  scopeData,
  type Transport,
} from "./tracking_cloud.ts";
import {
  approvedInvestigation,
  type InvestigationPolicy,
  isInvestigation,
  previewInvestigation,
} from "./tracking_investigation.ts";
export {
  type InvestigationApproval,
  investigationReady,
  investigationStatus,
  previewInvestigation,
} from "./tracking_investigation.ts";
import {
  type Intent,
  investigationReceipt,
  reservationDigest,
  type Service,
  TrackingLedger,
} from "./tracking_ledger.ts";

export type TrackingOptions = InvestigationPolicy & PriorityPolicy & {
  send: Transport;
  outbox: Pick<Outbox, "reserveTrackingLink">;
  // Recheck the live queue immediately before dispatch. On initial creation
  // also verify that the migration inventory permits a new object.
  canWrite: (op: Operation, creating: boolean) => boolean;
};

export function trackingScope(site: CloudSite): Promise<string> {
  return hash(scopeData(site));
}

function investigationFingerprint(scope: string, key: string, op: Operation) {
  return createHash("sha256").update(
    JSON.stringify([scope, key, op.event, op.payload, "investigation-v1"]),
  ).digest("hex");
}

// Explicit historical export only. Never substitute this for live verification
// of the page, the CI artifacts, or the current QA gate.
export async function restoreInvestigation(
  outbox: Outbox,
  ledger: TrackingLedger,
  issue: number,
  id: number,
  options: {
    site: CloudSite;
    canRead: (issue: number) => boolean;
    reviewer: string;
  },
) {
  try {
    const site = structuredClone(options.site);
    const { reviewer, canRead } = options;
    const key = "Floorp/confluence/" + issue + "/" + id;
    ensure(canRead(issue) === true);
    const scope = await trackingScope(site);
    const step = ledger.investigation(key);
    ensure(
      step && step.issue === issue && step.scope === scope &&
        canRead(issue) === true,
    );
    const op = outbox.receivedInvestigation(issue, id, step.result.receipt);
    ensure(op);
    const preview = previewInvestigation(op, site, reviewer);
    const { digest, attempt, coverage, event } = step.record;
    ensure(
      step.fingerprint === investigationFingerprint(scope, key, op) &&
        step.record.end - step.record.start === preview.entry.length &&
        preview.digest === digest && preview.attempt === attempt &&
        preview.coverage === coverage && preview.event === event,
    );
    return {
      source: "local-history" as const,
      issue,
      id,
      event,
      attempt,
      coverage,
      entry: preview.entry,
      receipt: step.result.receipt,
      version: step.result.version,
      page: step.result.id,
    };
  } catch {
    return null;
  }
}

// Recheck the historical append against the latest page without needing
// the original CI artifacts. Never return an unverified fragment.
export async function readInvestigation(
  ledger: TrackingLedger,
  key: string,
  options: {
    site: CloudSite;
    send: Transport;
    canRead: (issue: number) => boolean;
  },
) {
  try {
    const step = ledger.investigation(key);
    if (!step) return null;
    const site = structuredClone(options.site);
    ensure(
      step.scope === await trackingScope(site) &&
        options.canRead(step.issue) === true,
    );
    const cloud = new CloudTracking(site, options.send);
    const { start, end } = step.record;
    const entry = await cloud.readAppend(
      step.issue,
      step.prior,
      step.result,
      start,
      end,
    );
    ensure(options.canRead(step.issue) === true);
    return { entry, receipt: step.result.receipt, record: step.record };
  } catch {
    return null;
  }
}

// Build from the reserved snapshot, never the current job. Reconciliation
// still uses the saved body hash, including for pre-upgrade comments.
function progressAttempt(op: Operation, attempt: number | undefined) {
  if (op.target !== "jira" || op.event !== "failure") return String(attempt);
  const { job } = JSON.parse(op.payload);
  const count = job.failures;
  ensure(
    attempt !== undefined && attempt > 0 && Number.isSafeInteger(count) &&
      count > 0 && count <= attempt,
  );
  const status = job.stage === "queued" && job.hold === null
    ? "再修正待ち"
    : job.stage === "blocked" && job.hold === "limit"
    ? "上限到達で保留"
    : job.stage === "blocked" && job.hold === "unchanged" && count > 1
    ? "同条件の反復で保留"
    : null;
  ensure(status);
  return `試行${attempt}・失敗${count}回・${status}`;
}

// Handles case tracking only. Route Discord, GitHub and feature knowledge
// separately. Site, stage names and authenticated HTTP transport are injected.
export function trackingAdapter(
  ledger: TrackingLedger,
  {
    site,
    stages,
    send,
    canWrite,
    outbox,
    reviewedInvestigation,
    reviewedPriority,
  }: TrackingOptions,
): AsyncAdapter {
  const location = structuredClone(site);
  const names = structuredClone(stages);
  const cloud = new CloudTracking(location, send);
  const scopeHash = trackingScope(location);
  const policy = {
    site: location,
    reviewedInvestigation,
    reviewedPriority,
    stages: names,
  };

  // Reuse exactly the same publication checks before and after waiting
  // for the ledger. Approval callbacks must be synchronous local reads.
  function authorize(intent: Intent, op: Operation, linkedKey?: string) {
    if (intent.peerId) {
      const peer = ledger.confirmed(
        intent.service === "jira" ? "confluence" : "jira",
        intent.issue,
      );
      ensure(
        peer?.intent.scope === intent.scope &&
          peer.result?.id === intent.peerId && peer.result.key === linkedKey,
      );
    }
    if (intent.investigation) {
      ensure(
        approvedInvestigation(op, policy).digest ===
          intent.investigation.digest,
      );
    }
    if (intent.priorityDigest) {
      try {
        ensure(approvedPriority(op, policy)?.digest === intent.priorityDigest);
      } catch {
        throw new BeforeDispatch("Priority approval unavailable");
      }
    }
    ensure(canWrite({ ...op }, !intent.prior) === true);
  }

  async function describe(key: string, op: Operation) {
    const service = op.target;
    ensure(
      (service === "jira" || service === "confluence") &&
        op.event !== "knowledge" &&
        Number.isSafeInteger(op.issue) && op.issue > 0 &&
        Number.isSafeInteger(op.id) && op.id > 0 &&
        key === "Floorp/" + service + "/" + op.issue + "/" + op.id,
    );
    const scope = await scopeHash;
    if (isInvestigation(op)) {
      // No approval or stage mapping is needed to reconcile a dispatched
      // operation. Legacy progress-only receipts cannot satisfy this digest.
      return {
        scope,
        service: service as Service,
        fingerprint: investigationFingerprint(scope, key, op),
      };
    }
    if (op.event === "tracking-link") {
      const link = JSON.parse(op.payload);
      ensure(link?.issue === op.issue && link.scope === scope);
      return {
        scope,
        service: service as Service,
        link,
        fingerprint: await hash(
          JSON.stringify([scope, key, op.event, op.payload]),
        ),
      };
    }
    const { job } = JSON.parse(op.payload);
    ensure(
      job?.issue === op.issue && job.hold !== "security" &&
        typeof job.stage === "string" && Object.hasOwn(names, job.stage) &&
        Number.isSafeInteger(job.attempt) && job.attempt >= 0,
    );
    const stage = names[job.stage as Stage];
    ensure(
      typeof stage === "string" && stage.trim() && stage.length <= 100 &&
        !/[\r\n]/.test(stage),
    );
    const fingerprint = await hash(
      JSON.stringify([scope, key, op.event, op.payload, stage]),
    );
    return {
      scope,
      fingerprint,
      stage,
      attempt: Number(job.attempt),
      service: service as Service,
    };
  }

  // Never post during lookup. Reserve each missing direction independently,
  // including after a crash between the ledger commit and outbox acknowledgement.
  function linkMissing({ issue, scope }: Intent) {
    const jira = ledger.confirmed("jira", issue);
    const page = ledger.confirmed("confluence", issue);
    if (
      !jira?.result || !page?.result || jira.intent.scope !== scope ||
      page.intent.scope !== scope
    ) return;
    for (
      const [source, peer] of [[jira, page.result], [
        page,
        jira.result,
      ]] as const
    ) {
      if (source.intent.peerId === null) {
        outbox.reserveTrackingLink(
          issue,
          source.intent.service,
          JSON.stringify({
            issue,
            scope,
            id: source.result!.id,
            peerId: peer.id,
          }),
        );
      }
    }
  }

  async function receipt(intent: Intent, hint?: string) {
    const saved = ledger.get(intent.key)?.result;
    const candidate = intent.prior
      ? hint
      : ledger.creations.get(intent.key, hint);
    const result = saved ?? await cloud.confirm(intent, candidate);
    if (!intent.prior && candidate) ensure(result.id === candidate);
    if (!saved && intent.investigation) {
      result.receipt = investigationReceipt(intent, result);
    }
    if (!saved) ensure(ledger.confirm(intent, result));
    linkMissing(intent);
    return result.receipt;
  }

  const lookup = async (key: string, op: Operation): Promise<Lookup> => {
    try {
      const { fingerprint } = await describe(key, op);
      const step = ledger.get(key);
      if (
        step?.intent.fingerprint !== fingerprint ||
        (step.intent.reservation !== undefined &&
          step.intent.reservation !==
            reservationDigest(step.intent, op.event, op.payload))
      ) return { kind: "unknown" };
      return {
        kind: "confirmed",
        receipt: await receipt(step.intent),
      };
    } catch {
      return { kind: "unknown" };
    }
  };

  return {
    lookup,
    async apply(key, input, recheck) {
      const op = { ...input };
      if (ledger.get(key)) {
        const known = await lookup(key, op);
        if (known.kind === "confirmed") return known.receipt;
        throw Error("Tracking reconciliation required");
      }
      let write, intent: Intent, linkedKey: string | undefined;
      try {
        const { scope, fingerprint, stage, attempt, service, link } =
          await describe(
            key,
            op,
          );
        const last = ledger.head(service, op.issue);
        if (last) {
          ensure(
            last.result && last.intent.scope === scope &&
              last.intent.serial < op.id,
          );
        } else {
          ensure(op.event === "opened" || op.event === "backlog");
        }
        const prior = last?.result;
        const other = ledger.confirmed(
          service === "jira" ? "confluence" : "jira",
          op.issue,
        );
        const linked = other?.intent.scope === scope ? other.result : undefined;
        linkedKey = linked?.key;
        if (link) {
          ensure(
            last?.intent.peerId === null && prior && linked &&
              link.id === prior.id && link.peerId === linked.id,
          );
        }
        const peer = !linked || (prior && !link)
          ? ""
          : location.origin + (service === "jira"
            ? "/wiki/pages/viewpage.action?pageId=" + linked.id
            : "/browse/" + linked.key);
        const priority = approvedPriority(op, policy);
        let investigation: Intent["investigation"];
        if (isInvestigation(op)) {
          const preview = approvedInvestigation(op, policy);
          ensure(prior && canWrite({ ...op }, false) === true);
          write = await cloud.preparePage(preview.title, preview.entry, prior);
          const end = write.expected.length;
          investigation = {
            event: preview.event,
            attempt: preview.attempt,
            coverage: preview.coverage,
            digest: preview.digest,
            start: end - preview.entry.length,
            end,
          };
        } else {
          // Progress entries include no investigation notes or reviewer text.
          const message = link ? key : [
            stage,
            progressAttempt(op, attempt),
            priority?.text,
            "https://github.com/" + REPO + "/issues/" + op.issue,
            key,
          ].filter(Boolean).join(" · ");
          write = await cloud.prepare(service, op.issue, message, prior, peer);
        }
        intent = {
          key,
          scope,
          service,
          issue: op.issue,
          serial: op.id,
          prior,
          peerId: peer ? linked!.id : last ? last.intent.peerId : null,
          fingerprint,
          expectedBodyHash: await hash(write.expected),
          priorityDigest: priority?.digest,
          investigation,
        };
        intent.reservation = reservationDigest(intent, op.event, op.payload);
        if (recheck) await recheck();
        authorize(intent, op, linkedKey);
      } catch (error) {
        if (ledger.get(key)) throw Error("Tracking reconciliation required");
        if (error instanceof BeforeDispatch) throw error;
        throw new NotSent("Tracking preflight rejected");
      }
      // No await between this durable claim and initiating the single write.
      // Any error after the claim, even a transport's NotSent, is uncertain.
      try {
        ensure(ledger.begin(intent, () => {
          try {
            authorize(intent, op, linkedKey);
          } catch {
            throw new BeforeDispatch("Tracking authorization changed");
          }
        }));
      } catch (error) {
        if (error instanceof BeforeDispatch) throw error;
        throw Error("Tracking reconciliation required");
      }
      try {
        return await receipt(intent, await cloud.write(write));
      } catch {
        throw Error("Tracking reconciliation required");
      }
    },
  };
}
