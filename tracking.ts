import {
  type AsyncAdapter,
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
  type Transport,
} from "./tracking_cloud.ts";
import {
  type Intent,
  type Service,
  TrackingLedger,
} from "./tracking_ledger.ts";

export type TrackingOptions = {
  site: CloudSite;
  stages: Readonly<Partial<Record<Stage, string>>>;
  send: Transport;
  outbox: Pick<Outbox, "reserveTrackingLink">;
  // Recheck the live queue immediately before dispatch. On initial creation
  // also verify that the migration inventory permits a new object.
  canWrite: (op: Operation, creating: boolean) => boolean;
};

export function trackingScope(site: CloudSite): Promise<string> {
  return hash(JSON.stringify([
    site.origin,
    site.projectId,
    site.issueTypeId,
    site.spaceId,
    site.parentId,
    site.accountId,
  ]));
}

// Handles case tracking only. Route Discord, GitHub and feature knowledge
// separately. Site, stage names and authenticated HTTP transport are injected.
export function trackingAdapter(
  ledger: TrackingLedger,
  { site, stages, send, canWrite, outbox }: TrackingOptions,
): AsyncAdapter {
  const location = structuredClone(site);
  const names = structuredClone(stages);
  const cloud = new CloudTracking(location, send);
  const scopeHash = trackingScope(location);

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
    const result = saved ?? await cloud.confirm(intent, hint);
    if (!saved) ensure(ledger.confirm(intent, result));
    linkMissing(intent);
    return result.receipt;
  }

  const lookup = async (key: string, op: Operation): Promise<Lookup> => {
    try {
      const { fingerprint } = await describe(key, op);
      const step = ledger.get(key);
      if (step?.intent.fingerprint !== fingerprint) return { kind: "unknown" };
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
    async apply(key, input) {
      const op = { ...input };
      if (ledger.get(key)) {
        const known = await lookup(key, op);
        if (known.kind === "confirmed") return known.receipt;
        throw Error("Tracking reconciliation required");
      }
      let write, intent: Intent;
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
        // Publish only the configured stage, stable identifiers and references.
        // The raw operation, notes and review text stay inside Steward.
        const message = link ? key : [
          stage,
          String(attempt),
          "https://github.com/" + REPO + "/issues/" + op.issue,
          key,
        ].filter(Boolean).join(" · ");
        write = await cloud.prepare(service, op.issue, message, prior, peer);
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
        };
        ensure(canWrite({ ...op }, !prior) === true);
      } catch {
        throw new NotSent("Tracking preflight rejected");
      }
      // No await between this durable claim and initiating the single write.
      // Any error after the claim, even a transport's NotSent, is uncertain.
      try {
        ensure(ledger.begin(intent));
        return await receipt(intent, await cloud.write(write));
      } catch {
        throw Error("Tracking reconciliation required");
      }
    },
  };
}
