import type { Queue } from "./queue.ts";
import {
  contributors,
  type KnowledgeLedger,
  type KnowledgeOptions,
  knowledgePrefix,
  previewKnowledge,
} from "./knowledge_delivery.ts";

export type DashboardKnowledge = Pick<KnowledgeOptions, "site" | "reviewed"> & {
  ledger: KnowledgeLedger;
  canView: (actor: string, issue: number) => boolean;
};

// Local approval status only. Do not contact source readers on a dashboard
// refresh, or expose another case through a shared feature's approval state.
export function knowledgeCounts(
  q: Queue,
  actor: string,
  config: DashboardKnowledge,
) {
  const counts = { waiting: 0, mismatch: 0, previous: 0, invalid: 0 };
  const visible = (issue: number) => {
    const job = q.get(issue);
    return !!job && job.hold !== "security" && !q.github.get(issue) &&
      config.canView(actor, issue) === true;
  };
  try {
    for (const op of q.outbox.knowledgeHeads()) {
      if (
        !visible(op.issue) || !contributors(config.ledger, op).every(visible)
      ) continue;
      if (!q.knowledgeSource(op.id)) {
        counts.invalid++;
        continue;
      }
      const approval = config.reviewed(op.id);
      if (!approval) {
        counts.waiting++;
        continue;
      }
      try {
        if (
          previewKnowledge(op, config.site, approval).digest !==
            approval.approvedDigest
        ) {
          counts.mismatch++;
          continue;
        }
      } catch {
        counts.invalid++;
        continue;
      }
      try {
        knowledgePrefix(q, config.ledger, op, config);
      } catch {
        counts.previous++;
      }
    }
    return counts;
  } catch {
    return null;
  }
}
