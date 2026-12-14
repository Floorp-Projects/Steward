import { createHash } from "node:crypto";
import type { Plan, Report } from "./actions.ts";
import type { Operation } from "./outbox.ts";
import type { Result } from "./queue.ts";
import {
  type CloudSite,
  ensure,
  scopeData,
  storageText,
  trackingTitle,
} from "./tracking_cloud.ts";
import type { Intent } from "./tracking_ledger.ts";

export type InvestigationApproval = {
  reviewer: string;
  approvedDigest: string;
};
export type InvestigationPolicy = {
  site: CloudSite;
  reviewedInvestigation?: (operationId: number) => InvestigationApproval | null;
};
type RecordKind = NonNullable<Intent["investigation"]>["event"];
type Coverage = NonNullable<Intent["investigation"]>["coverage"];
const headings = {
  baseline: "再現と受入条件",
  proposal: "変更と判断",
  result: "QA 実行記録",
};
export function isInvestigation(op: Readonly<Operation>) {
  return op.target === "confluence" && Object.hasOwn(headings, op.event);
}

function positive(n: unknown): asserts n is number {
  ensure(typeof n === "number" && Number.isSafeInteger(n) && n > 0);
}
function sha(value: unknown) {
  ensure(typeof value === "string" && /^[0-9a-f]{40}$/.test(value));
  return value;
}
function digest(value: unknown) {
  ensure(typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value));
  return value;
}
function text(value: unknown, limit = 10000) {
  ensure(
    typeof value === "string" && value.trim() && value.length <= limit &&
      !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value),
  );
  return storageText(value);
}
function flag(value: unknown) {
  ensure(typeof value === "boolean");
  return value ? "はい" : "いいえ";
}
function line(label: string, content: string) {
  return "<p><strong>" + label + "</strong>　" + content + "</p>";
}
function list(label: string, items: unknown) {
  ensure(Array.isArray(items) && items.length);
  return "<p><strong>" + label + "</strong></p><ol>" +
    items.map((v) => "<li>" + text(v) + "</li>").join("") + "</ol>";
}
function baseline(r: Record<string, unknown>) {
  return line("環境", text(r.os) + " · " + text(r.version)) +
    list("再現手順", r.steps) + line("期待", text(r.expected)) +
    line("実際", text(r.actual)) +
    line("影響", text(r.impact)) + line("再現を確認", flag(r.reproduced)) +
    line("修正前", text(r.before)) + list("受入条件", r.criteria);
}
function proposal(r: Record<string, unknown>) {
  ensure(
    Array.isArray(r.approaches) &&
      r.approaches.some((v) => v?.accepted === true),
  );
  return line("変更 SHA", sha(r.sha)) + line("原因", text(r.cause)) +
    r.approaches.map((v, i) => {
      ensure(typeof v.accepted === "boolean");
      return line(
        "案 " + (i + 1) + (v.accepted ? " · 採用" : " · 不採用"),
        text(v.plan),
      ) +
        line("判断者", text(v.decidedBy, 160)) + line("理由", text(v.reason));
    }).join("") + line("修正", text(r.fix)) + line("修正後", text(r.after)) +
    line("リスク", text(r.risks)) + line("回帰確認", text(r.regression));
}

type Evidence = Pick<Report, "artifacts" | "checks"> & {
  plan: Plan;
  provenance?: {
    pr: number;
    base: string;
    diff: string;
    context: string;
    implementers: string[];
    conclusion: string;
    verification?: string;
    verifier?: string;
    criteria?: number[];
    regression?: number;
    review?: string;
    reviewer?: string;
  };
};
const systems = ["windows", "macos", "linux"] as const;
const states = ["passed", "failed", "pending"];
const qaStates = [...states, "partial"];
function alias(v: unknown) {
  ensure(typeof v === "string" && /^[\w.:-]{1,128}$/.test(v));
  return v;
}
function run(id: unknown, attempt: unknown) {
  positive(id);
  positive(attempt);
  return id + "/" + attempt;
}

// Preserve the measured artifact and CI identities. A missing or partial
// observation is recorded explicitly and never receives a formal receipt.
function qa(r: Result & { stage: string; evidence?: Evidence }) {
  ensure(
    ["trial", "shadow", "enforce"].includes(r.mode) &&
      states.includes(r.ci) && qaStates.includes(r.qa) &&
      ["queued", "blocked", "qa", "review"].includes(r.stage),
  );
  let entry = line("対象 SHA", sha(r.sha)) +
    line("実行 / 試行", text(r.run, 128)) +
    line(
      "判定",
      text(r.mode) + " · CI " + text(r.ci) + " · QA " + text(r.qa) + " · " +
        text(r.stage),
    ) +
    line("証拠を確認", flag(r.evidenceVerified)) +
    line("回帰を確認", flag(r.regressionVerified)) +
    line("レビュー済み", flag(r.reviewClear));
  if (r.stage === "qa" && r.holdReason) {
    entry += line("保留理由", text(r.holdReason));
  }
  if (!r.evidence) return { entry, formal: false };
  const { plan: p, checks, artifacts, provenance: proof } = r.evidence;
  ensure(
    p.sha === r.sha && run(p.runId, p.attempt) === r.run &&
      Array.isArray(p.cases) && Array.isArray(p.required) &&
      Array.isArray(checks) && Array.isArray(artifacts),
  );
  entry += line("版 / ビルド", text(p.version) + " · " + text(p.build)) +
    line("正式 QA 有効", flag(p.enabled));
  if (p.definitionDigest) entry += line("実行定義", digest(p.definitionDigest));
  for (const os of systems) {
    if (p.excluded[os] !== undefined) {
      entry += line("対象外 · " + os, text(p.excluded[os]));
    }
  }
  const seen = new Map<number, string>();
  const caseId = (c: Plan["cases"][number]) => c.os + "/" + c.name;
  const scheduled = new Set(p.cases.map(caseId));
  const measured = new Map(artifacts.map((a) => [caseId(a), a]));
  const required = new Set(p.required);
  const ci = new Map(checks.map((c) => [c.name, c]));
  ensure(
    scheduled.size === p.cases.length && measured.size === artifacts.length &&
      artifacts.every((a) => scheduled.has(caseId(a))) &&
      required.size === p.required.length && ci.size === checks.length &&
      checks.every((c) => required.has(c.name)),
  );
  for (const [index, c] of p.cases.entries()) {
    ensure(systems.includes(c.os));
    const a = measured.get(caseId(c));
    let observation = "原本未確認";
    if (a) {
      positive(a.id);
      ensure(
        a.sha === r.sha && a.runId === p.runId && a.attempt === p.attempt &&
          a.version === p.version && a.build === p.build &&
          qaStates.includes(a.status) &&
          a.actualDigest === digest(a.digest) &&
          (!seen.has(a.id) || seen.get(a.id) === a.digest),
      );
      seen.set(a.id, a.digest);
      observation = text(a.status) + " · 成果物 " + a.id + " · " +
        a.actualDigest;
    }
    entry += line(
      "ケース " + (index + 1),
      text(c.os) + " · " + text(c.name) + " · " + observation,
    );
  }
  for (const name of p.required) {
    const pin = p.checkRuns?.[name];
    const c = ci.get(name);
    if (c) {
      ensure(
        c.sha === r.sha && states.includes(c.status) &&
          (!pin || (c.runId === pin.runId && c.attempt === pin.attempt)),
      );
    }
    entry += line(
      "必須 CI",
      text(name) + " · " + (pin ? run(pin.runId, pin.attempt) : "実行未固定") +
        " · " + (c ? text(c.status) : "未確認"),
    );
  }
  if (!proof) return { entry, formal: false };
  positive(proof.pr);
  ensure(
    states.includes(proof.conclusion) && Array.isArray(proof.implementers) &&
      proof.implementers.length && proof.base !== r.sha,
  );
  entry += line("PR", "#" + proof.pr + " · " + text(proof.conclusion)) +
    line("ベース SHA", sha(proof.base)) + line("差分", digest(proof.diff)) +
    line("実装担当", proof.implementers.map(alias).join(" · ")) +
    line("判定対象", digest(proof.context));
  const checkedCase = (n: unknown) => {
    ensure(
      typeof n === "number" && Number.isSafeInteger(n) && n >= 0 &&
        n < p.cases.length,
    );
    return n + 1;
  };
  if (proof.verification) {
    const actor = alias(proof.verifier);
    ensure(
      !proof.implementers.includes(actor) &&
        Array.isArray(proof.criteria) && proof.criteria.length,
    );
    entry += line("検証", actor + " · " + alias(proof.verification)) +
      line("受入条件順のケース", proof.criteria.map(checkedCase).join(" · ")) +
      line("回帰ケース", String(checkedCase(proof.regression)));
  }
  if (proof.review) {
    const actor = alias(proof.reviewer);
    ensure(
      !proof.implementers.includes(actor) &&
        proof.verification !== proof.review,
    );
    entry += line("レビュー", actor + " · " + alias(proof.review));
  }
  const formal = r.stage === "review" && r.mode === "enforce" && p.enabled &&
    r.evidenceVerified && r.regressionVerified && r.reviewClear &&
    !!proof.verification && !!proof.review && proof.conclusion === "passed" &&
    r.ci === "passed" && r.qa === "passed" && p.cases.length > 0 &&
    systems.every((os) =>
      p.cases.some((c) => c.os === os) === (p.excluded[os] === undefined)
    ) &&
    p.cases.length === artifacts.length &&
    artifacts.every((a) => a.status === "passed") &&
    p.required.length > 0 && p.required.length === checks.length &&
    checks.every((c) => c.status === "passed" && !!p.checkRuns?.[c.name]);
  ensure(r.stage !== "review" || formal);
  return { entry, formal };
}

export function previewInvestigation(
  op: Readonly<Operation>,
  site: CloudSite,
  reviewer: string,
) {
  ensure(isInvestigation(op));
  positive(op.id);
  positive(op.issue);
  const { job, detail } = JSON.parse(op.payload);
  ensure(
    job?.issue === op.issue && job.hold !== "security" &&
      typeof detail === "string",
  );
  positive(job.attempt);
  const data = JSON.parse(detail);
  const event = op.event as RecordKind;
  const key = "Floorp/confluence/" + op.issue + "/" + op.id;
  const title = trackingTitle(op.issue);
  let coverage: Coverage = "record";
  let entry = "<h3>" + headings[event] + " · 作業試行 " + job.attempt + "</h3>";
  if (event === "result") {
    ensure(
      job.stage === data.stage && job.sha === data.sha &&
        (job.expected === data.run ||
          (job.expected === null &&
            ["queued", "blocked"].includes(data.stage))),
    );
    const result = qa(data);
    coverage = result.formal ? "formal" : "incomplete";
    entry += result.entry +
      line(
        "正式な合格の根拠",
        result.formal ? "確認済み" : "未確定または不合格",
      );
  } else {
    ensure(job.stage === "working" && data.attempt === job.attempt);
    entry += event === "baseline"
      ? baseline(data.record)
      : proposal(data.record);
  }
  entry += line("掲載確認", text(reviewer, 160) + " · " + key);
  ensure(new TextEncoder().encode(entry).length < 2 ** 20);
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify([
    scopeData(site),
    title,
    key,
    event,
    op.payload,
    coverage,
    entry,
  ])).digest("hex");
  return {
    entry,
    digest,
    title,
    event,
    attempt: Number(job.attempt),
    coverage,
  };
}

export function approvedInvestigation(
  op: Readonly<Operation>,
  policy: InvestigationPolicy,
) {
  const approval = policy.reviewedInvestigation?.(op.id);
  ensure(approval);
  const preview = previewInvestigation(op, policy.site, approval.reviewer);
  ensure(preview.digest === approval.approvedDigest);
  return preview;
}

export function investigationStatus(
  op: Readonly<Operation>,
  policy: InvestigationPolicy,
) {
  if (!isInvestigation(op)) return "progress";
  try {
    const approval = policy.reviewedInvestigation?.(op.id);
    const preview = previewInvestigation(
      op,
      policy.site,
      approval?.reviewer ?? "pending",
    );
    if (!approval) return "pending-approval";
    return preview.digest === approval.approvedDigest
      ? "ready"
      : "approval-mismatch";
  } catch {
    return "invalid";
  }
}

export function investigationReady(
  op: Readonly<Operation>,
  policy: InvestigationPolicy,
) {
  const status = investigationStatus(op, policy);
  return status === "progress" || status === "ready";
}
