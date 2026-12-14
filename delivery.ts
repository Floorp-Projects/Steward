import type { AsyncAdapter, Operation } from "./outbox.ts";
import type { Queue } from "./queue.ts";

export type DispatchCheck = (op: Readonly<Operation>) => boolean;
export type Routes = {
  // Missing local evidence must not spend an attempt. An operation already
  // dispatched still needs read-only reconciliation after losing approval.
  ready?: DispatchCheck;
  // Enable only when knowledge uses its own page per feature, shared across cases.
  featurePages?: boolean;
  tracking?: AsyncAdapter;
  knowledge?: AsyncAdapter;
  proposal?: AsyncAdapter;
  question?: AsyncAdapter;
  githubIssue?: AsyncAdapter;
  discord?: AsyncAdapter;
};

// A missing route leaves the operation and its retry budget intact. Earlier
// operations on the same destination and case still take precedence.
export async function deliverConfigured(
  q: Queue,
  configure: (check: DispatchCheck) => Routes,
  signal: AbortSignal,
) {
  const version = q.modeRevision();
  const stopped = () =>
    signal.aborted || q.mode() === "emergency" || q.modeRevision() !== version;
  if (stopped()) return;
  const routes = configure((op) =>
    !signal.aborted && q.outbox.canDispatch(op, version)
  );
  await q.outbox.drainRoutes((op) => {
    if (stopped()) return;
    if (!op.uncertain && routes.ready) {
      try {
        if (routes.ready(op) !== true || stopped()) return;
      } catch {
        return;
      }
    }
    switch (op.target) {
      case "jira":
        return routes.tracking;
      case "confluence":
        return op.event === "knowledge" ? routes.knowledge : routes.tracking;
      case "github":
        return op.event === "qa"
          ? routes.proposal
          : op.event === "reporter"
          ? routes.question
          : routes.githubIssue;
      case "discord":
        return routes.discord;
    }
  }, routes.featurePages);
}
