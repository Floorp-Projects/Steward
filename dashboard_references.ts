import { type Queue, REPO } from "./queue.ts";
import type { DashboardTracking } from "./controls.ts";
import {
  reservationDigest,
  type Service,
  validTrackingReceipt,
} from "./tracking_ledger.ts";
export type PublicationNote = {
  event: "baseline" | "proposal" | "result";
  attempt: number;
  version: number;
  coverage: "record" | "formal" | "incomplete";
};
function publicationNotes(
  q: Queue,
  config: DashboardTracking,
  issue: number,
  page: string,
  latestVersion: number,
) {
  const notes: PublicationNote[] = [];
  for (const id of q.outbox.latestInvestigationIds(issue)) {
    const step = config.ledger.investigation(
      "Floorp/confluence/" + issue + "/" + id,
    );
    if (
      !step || step.scope !== config.scope || step.issue !== issue ||
      step.result.id !== page ||
      step.result.version > latestVersion ||
      !validTrackingReceipt(step.intent, step.result)
    ) continue;
    const op = q.outbox.receivedInvestigation(issue, id, step.result.receipt);
    const { event, attempt, coverage } = step.record;
    if (
      !op || op.event !== event || !positive(attempt) ||
      !/^sha256:[0-9a-f]{64}$/.test(step.record.digest) ||
      reservationDigest(step.intent, op.event, op.payload) !==
        step.intent.reservation ||
      JSON.parse(op.payload)?.job?.attempt !== attempt ||
      (event === "result"
        ? coverage !== "formal" && coverage !== "incomplete"
        : coverage !== "record")
    ) continue;
    notes.push({ event, attempt, version: step.result.version, coverage });
  }
  return notes;
}
type Link = {
  kind: "pull" | "commit" | "qa" | Service;
  href: string;
  notes?: PublicationNote[];
};
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export function publications(q: Queue) {
  const links = new Map<number, Link[]>();
  const base = "https://github.com/" + REPO;
  for (const { issue, sha, publication, formal } of q.dashboardPublications()) {
    if (
      !positive(issue) || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)
    ) continue;
    const proof = typeof formal === "string" ? JSON.parse(formal) : null;
    const verified = proof?.enabled === 1 && proof.sha === sha &&
      positive(proof.pr) &&
      positive(proof.id) && positive(proof.attempt) &&
      proof.run === proof.id + "/" + proof.attempt &&
      typeof proof.context === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(proof.context);
    if (verified && positive(publication) && proof.pr !== publication) continue;
    const pr = verified ? proof.pr : publication;
    if (!positive(pr)) continue;
    const refs: Link[] = [
      { kind: "pull", href: base + "/pull/" + pr },
      { kind: "commit", href: base + "/commit/" + sha },
    ];
    if (verified) {
      refs.push({
        kind: "qa",
        href: base + "/actions/runs/" + proof.id + "/attempts/" + proof.attempt,
      });
    }
    links.set(issue, refs);
  }
  return links;
}

export function trackingLinks(
  q: Queue,
  config: DashboardTracking,
  actor: string,
  issue: number,
) {
  const links: Link[] = [];
  for (const service of ["jira", "confluence"] as const) {
    try {
      if (config.canView(actor, service, issue) !== true) continue;
      const step = config.ledger.confirmed(service, issue);
      if (!step?.result) continue;
      const { intent, result } = step;
      const { id, key, receipt } = result;
      if (
        intent.scope !== config.scope || intent.issue !== issue ||
        intent.service !== service || !positive(intent.serial) ||
        intent.key !==
          "Floorp/" + service + "/" + issue + "/" + intent.serial ||
        !validTrackingReceipt(intent, result) ||
        !/^[0-9a-f]{64}$/.test(result.bodyHash)
      ) continue;
      const op = q.outbox.receivedTracking(
        issue,
        intent.serial,
        service,
        receipt,
      );
      if (
        !op ||
        reservationDigest(intent, op.event, op.payload) !== intent.reservation
      ) continue;
      if (intent.investigation) {
        const record = config.ledger.investigation(intent.key);
        if (
          !record || record.scope !== config.scope ||
          record.result.receipt !== receipt || record.record.event !== op.event
        ) continue;
      }
      const notes = service === "confluence"
        ? publicationNotes(q, config, issue, id, result.version)
        : [];
      if (config.canView(actor, service, issue) !== true) continue;
      if (service === "jira") {
        links.push({ kind: service, href: config.origin + "/browse/" + key });
      } else {
        links.push({
          kind: service,
          ...(notes.length ? { notes } : {}),
          href: config.origin + "/wiki/pages/viewpage.action?pageId=" + id,
        });
      }
    } catch {
      // Missing access or an unavailable tracking ledger cannot disable stop controls.
    }
  }
  return links;
}
