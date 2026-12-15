import type { AsyncAdapter, Operation, Target } from "./outbox.ts";
import type { Queue } from "./queue.ts";
import { BeforeDispatch, NotSent } from "./outbox.ts";
import {
  canVerify,
  type OpeningReader,
  verifyOpening,
} from "./github_content.ts";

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
  readOpening?: OpeningReader,
  target?: Target,
) {
  const version = q.modeRevision();
  const stopped = () =>
    signal.aborted || q.mode() === "emergency" || q.modeRevision() !== version;
  if (stopped()) return;
  const routes = configure((op) =>
    !signal.aborted && q.outbox.canDispatch(op, version)
  );
  await q.outbox.drainRoutes(
    (op) => {
      if (stopped()) return;
      if (!op.uncertain && routes.ready) {
        try {
          if (routes.ready(op) !== true || stopped()) return;
        } catch {
          return;
        }
      }
      const route = () => {
        switch (op.target) {
          case "jira":
            return routes.tracking;
          case "confluence":
            return op.event === "knowledge"
              ? routes.knowledge
              : routes.tracking;
          case "github":
            return op.event === "qa"
              ? routes.proposal
              : op.event === "reporter"
              ? routes.question
              : routes.githubIssue;
          case "discord":
            return routes.discord;
        }
      };
      const adapter = route();
      if (!adapter || op.uncertain) return adapter;
      const proof = q.openingProof(op.issue);
      if (proof && !canVerify(proof, readOpening)) return;
      return {
        lookup: (key, input) => adapter.lookup(key, input),
        async apply(key, input) {
          let withheld = false;
          const recheck = async () => {
            if (!proof) return;
            if (
              stopped() ||
              !await verifyOpening(q, proof, readOpening, signal) ||
              stopped()
            ) {
              withheld = true;
              throw new BeforeDispatch("Opening could not be verified");
            }
          };
          // Reject before any remote preparation, including custom adapters.
          // Built-in writers repeat the check after asynchronous preparation.
          if (proof) await recheck();
          try {
            return await adapter.apply(key, input, proof ? recheck : undefined);
          } catch (error) {
            if ((withheld || stopped()) && error instanceof NotSent) {
              throw new BeforeDispatch();
            }
            throw error;
          }
        },
      };
    },
    routes.featurePages,
    target,
    stopped,
  );
}
