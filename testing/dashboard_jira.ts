import { type Queue } from "../queue.ts";
import { type TrackingLedger } from "../tracking_ledger.ts";
import { trackingAdapter, trackingScope } from "../tracking.ts";
import { type JiraIntent, reconcileWorkflow } from "../jira_workflow.ts";
import { site, TrackingFixture } from "./services.ts";

// Use three actual local reservations. Only the transport and approval
// source are simulated. Do not inject dashboard counters into responses.
export async function stageTransition(
  q: Queue,
  ledger: TrackingLedger,
  issue: number,
  rejected = false,
) {
  const task = String(1000 + issue), key = "DEMO-" + issue;
  const cloud = new TrackingFixture(issue, site.origin, { id: task, key });
  const adapter = trackingAdapter(ledger, cloud.options(q));
  await q.outbox.drainRoutes(
    (op) => op.issue === issue ? adapter : undefined,
    false,
    "jira",
  );
  const step = ledger.head("jira", issue);
  if (!step?.result) throw Error("Missing synthetic task receipt");
  const scope = await trackingScope(site);
  const approval = {
    issue,
    scope,
    task,
    key,
    operation: step.intent.serial,
    receipt: step.result.receipt,
    stage: "queued" as const,
    revision: q.revision(issue),
    approval: "review-" + issue,
    from: "10",
    to: "11",
    transition: "12",
    version: "v1",
  };
  const writes: JiraIntent[] = [];
  const run = () =>
    reconcileWorkflow(
      q,
      ledger,
      scope,
      {
        guarantee: "compare-and-transition",
        reviewed: (id) => id === issue ? approval : null,
        read: (asyncRef) =>
          Promise.resolve({
            ...asyncRef,
            version: "v1",
            status: "10",
            available: [{ id: "12", to: "11" }],
          }),
        transitionIfUnchanged(intent) {
          writes.push(intent);
          throw Error("Synthetic response lost");
        },
        lookup: (dispatch) =>
          Promise.resolve(
            rejected && writes[0]?.dispatch === dispatch
              ? {
                kind: "fenced-absent",
                intent: writes[0],
                event: "absent-" + issue,
                version: "v1",
              }
              : null,
          ),
      },
      () => true,
      undefined,
      new AbortController().signal,
    );
  await run();
  await run();
  if (writes.length !== 1) {
    throw Error("Unexpected synthetic Jira transition count");
  }
}
