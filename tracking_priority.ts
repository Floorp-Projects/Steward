import { createHash } from "node:crypto";
import type { Operation } from "./outbox.ts";
import type { Stage } from "./queue.ts";
import { type CloudSite, ensure, scopeData } from "./tracking_cloud.ts";

type Policy = {
  site: CloudSite;
  stages: Readonly<Partial<Record<Stage, string>>>;
};
type Draft = { summary: string; reviewer: string };
export type PriorityApproval = Draft & { approvedDigest: string };
export type PriorityPolicy = Policy & {
  reviewedPriority?: (operationId: number) => PriorityApproval | null;
};
export function isPriority(op: Readonly<Operation>) {
  return op.target === "jira" && op.event === "priority";
}

// The original reason may include internal notes or an entire triage record.
// Bind approval to it, but send only the separately reviewed one-line summary.
export function previewPriority(
  op: Readonly<Operation>,
  policy: Policy,
  { summary, reviewer }: Draft,
) {
  ensure(
    isPriority(op) && Number.isSafeInteger(op.id) && op.id > 0 &&
      Number.isSafeInteger(op.issue) && op.issue > 0,
  );
  const { job, detail } = JSON.parse(op.payload);
  ensure(
    job?.issue === op.issue && job.hold !== "security" &&
      typeof detail === "string" && Object.hasOwn(policy.stages, job.stage),
  );
  const stage = policy.stages[job.stage as Stage];
  const { priority, source, reason } = JSON.parse(detail);
  ensure(
    typeof stage === "string" && stage.trim() && typeof reviewer === "string" &&
      /^[\w.:-]{1,128}$/.test(reviewer) &&
      typeof summary === "string" && summary.trim() === summary &&
      summary.length > 0 && summary.length <= 500 &&
      !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(summary) &&
      typeof reason === "string" && reason.trim() &&
      Number.isInteger(priority) && priority >= 0 && priority <= 4 &&
      (source === "human"
        ? job.manual === priority
        : source === "agent" && job.manual === null &&
          job.priority === priority),
  );
  const text = "優先度 P" + priority + "（" +
    (source === "human" ? "手動" : "自動") + "） " + summary;
  const digest = createHash("sha256").update(
    JSON.stringify([
      "jira-priority-v1",
      scopeData(policy.site),
      op.issue,
      op.id,
      op.payload,
      stage,
      text,
      reviewer,
    ]),
  ).digest("hex");
  return { text, digest };
}
export function approvedPriority(
  op: Readonly<Operation>,
  policy: PriorityPolicy,
) {
  if (!isPriority(op)) return;
  const approval = policy.reviewedPriority?.(op.id);
  ensure(approval);
  const result = previewPriority(op, policy, approval);
  ensure(result.digest === approval.approvedDigest);
  return result;
}

export function priorityStatus(
  op: Readonly<Operation>,
  policy: PriorityPolicy,
) {
  if (!isPriority(op)) return "progress";
  const approval = policy.reviewedPriority?.(op.id);
  if (!approval) return "pending-approval";
  try {
    return previewPriority(op, policy, approval).digest ===
        approval.approvedDigest
      ? "ready"
      : "approval-mismatch";
  } catch {
    return "invalid";
  }
}
