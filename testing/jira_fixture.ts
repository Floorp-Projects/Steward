import { opened } from "../demo.ts";
import { Queue } from "../queue.ts";
import { site, TrackingFixture } from "./services.ts";
import { TrackingLedger } from "../tracking_ledger.ts";
import { trackingScope } from "../tracking.ts";
import { deliverServices } from "../service_delivery.ts";
import type {
  JiraApproval,
  JiraIntent,
  JiraReceipt,
  JiraWorkflow,
} from "../jira_workflow.ts";

const signal = new AbortController().signal;
export async function setupJira(path: string) {
  const q = new Queue(path),
    ledger = new TrackingLedger(path),
    cloud = new TrackingFixture();
  q.receive(opened(88));
  const op = q.outbox.pending("jira")[0];
  const approval: JiraApproval = {
    issue: 88,
    scope: await trackingScope(site),
    task: "23",
    key: "DEMO-1",
    operation: op.id,
    stage: "queued",
    revision: q.revision(88),
    receipt: "jira/23/issue/23",
    from: "10",
    to: "20",
    transition: "30",
    version: "v1",
    approval: "review-1",
  };
  const writes: JiraIntent[] = [];
  const state = {
    approval: approval as JiraApproval | null,
    result: null as JiraReceipt | null,
    version: "v1",
    reads: 0,
  };
  const workflow: JiraWorkflow = {
    guarantee: "compare-and-transition",
    reviewed: (issue) => issue === 88 ? state.approval : null,
    read: (ref) => {
      state.reads++;
      return Promise.resolve({
        ...ref,
        status: "10",
        version: state.version,
        available: [{ id: "30", to: "20" }],
      });
    },
    transitionIfUnchanged(intent) {
      writes.push(intent);
      throw Error("reply lost");
    },
    lookup: () => Promise.resolve(state.result),
  };
  const run = (queue = q, store = ledger, w = workflow) =>
    deliverServices(
      queue,
      {
        tracking: {
          ...cloud.options(queue),
          ledger: store,
          spaceKey: "DEMO",
          workflow: w,
        },
      },
      signal,
      "jira",
    );
  return { q, ledger, cloud, workflow, run, writes, state, approval };
}
