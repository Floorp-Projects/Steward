// Stable, public categories only. Never display a provider error or free-form reason.
const mergeLabels = {
  mergePending: "マージ後の確認待ち",
  mergeProof: "マージの証拠を確認できません",
  mergeSetup: "マージの確認先が未設定です",
  mergeLocale: "完了案内の言語を確認できません",
};
export type MergeWait = keyof typeof mergeLabels;
export function isMergeWait(value: unknown): value is MergeWait {
  return typeof value === "string" && Object.hasOwn(mergeLabels, value);
}
export const qaWaitLabels = {
  ...mergeLabels,
  publication: "PR の受領を確認できません",
  pull: "PR の最新状態を確認できません",
  schedule: "QA・必須 CI の実行計画を確認できません",
  timeout: "照合が時間切れになりました",
  evidence: "検証資料を確認できません",
  mismatch: "検証資料の内容が一致しません",
  changed: "照合中に確認内容が変わりました",
  records: "調査・修正記録が不足しています",
  review: "独立レビューの承認待ち",
  verification: "受入条件・回帰試験の確認待ち",
  ci: "必須 CI の結果待ち",
  results: "正式 QA の結果待ち",
  policy: "QA の定義変更を再確認中",
  approval: "承認の変更を再確認中",
  head: "PR の変更を再確認中",
  workflowFailed: "QA または必須 CI の合格が失効しました",
  checks: "QA または必須 CI の合格を再確認中",
  incomplete: "検証とレビューの確認待ち",
};
export type QAWait = keyof typeof qaWaitLabels;
export function requiresRecheck(reason?: QAWait) {
  return reason === "workflowFailed" || reason === "checks";
}
