import { ensure, storageText } from "./tracking_cloud.ts";
// Case records are immutable within an attempt. Apply the same per-field
// rules before reserving a publication and when rendering a saved record.
export function caseText(value: unknown, limit = 10000): value is string {
  return typeof value === "string" && value.length <= limit &&
    value.trim() !== "" &&
    !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value);
}

export const headings = {
  baseline: "再現と受入条件",
  proposal: "変更と判断",
  result: "QA 実行記録",
};
export function sha(value: unknown) {
  ensure(typeof value === "string" && /^[0-9a-f]{40}$/.test(value));
  return value;
}
export function text(value: unknown, limit = 10000) {
  ensure(caseText(value, limit));
  return storageText(value);
}
export function flag(value: unknown) {
  ensure(typeof value === "boolean");
  return value ? "はい" : "いいえ";
}
export function line(label: string, content: string) {
  return "<p><strong>" + label + "</strong>　" + content + "</p>";
}
function list(label: string, items: unknown) {
  ensure(Array.isArray(items) && items.length);
  return "<p><strong>" + label + "</strong></p><ol>" +
    items.map((v) => "<li>" + text(v) + "</li>").join("") + "</ol>";
}
export function baseline(r: Record<string, unknown>) {
  return line("環境", text(r.os) + " · " + text(r.version)) +
    list("再現手順", r.steps) + line("期待", text(r.expected)) +
    line("実際", text(r.actual)) +
    line("影響", text(r.impact)) + line("再現を確認", flag(r.reproduced)) +
    line("修正前", text(r.before)) + list("受入条件", r.criteria);
}
export function proposal(r: Record<string, unknown>) {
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

export function heading(event: keyof typeof headings, attempt: number) {
  return "<h3>" + headings[event] + " · 作業試行 " + attempt + "</h3>";
}
export function footer(reviewer: string, key: string) {
  return line("掲載確認", text(reviewer, 160) + " · " + key);
}
export function fitsEntry(entry: string) {
  return new TextEncoder().encode(entry).length < 2 ** 20;
}
// The operation ID and reviewer are assigned later. Reserve room for
// the longest escaped reviewer and ID. Existing page size is checked on append.
export function fitsRecord(
  job: { issue: number; attempt: number },
  event: "baseline" | "proposal",
  record: Record<string, unknown>,
) {
  const body = event === "baseline" ? baseline(record) : proposal(record);
  return fitsEntry(
    heading(event, job.attempt) + body +
      footer(
        "&".repeat(160),
        "Floorp/confluence/" + job.issue + "/" + Number.MAX_SAFE_INTEGER,
      ),
  );
}
