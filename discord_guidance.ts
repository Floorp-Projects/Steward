export const currentRendering = 2;
import type { Job } from "./queue.ts";

// Only fixed instructions may be disclosed. Never include logs or free text.
export function guidance(job: Pick<Job, "hold" | "reason" | "stage">) {
  if (job.stage === "blocked") {
    switch (job.hold) {
      case "quota":
        return "契約枠の残量と有効期限を確認してください。追加購入は行いません。";
      case "interrupted":
        return job.reason === "emergency"
          ? "緊急停止しました。作業環境の終了を確認してください。"
          : "作業を中断しました。終了状況と保存済みの変更を確認してください。";
      case "spec":
        return "管理画面で仕様の選択肢と影響を確認し、判断理由を記録してください。";
      case "handoff":
        return "人間への引き継ぎ待ちです。担当者と再開条件を確認してください。";
      case "limit":
        return "試行上限に達しました。再開前に前回から変わった条件を確認してください。";
      case "unchanged":
        return "同じ条件で失敗が続いています。再現条件と修正方針を確認してください。";
      default:
        return "管理画面で保留の理由と再開条件を確認してください。";
    }
  }
  switch (job.stage) {
    case "queued":
      return "管理画面で優先度と作業順を確認してください。";
    case "working":
      return "作業状況を確認し、補足情報があればこのスレッドに残してください。";
    case "qa":
      return "対象の変更と最新の QA・必須 CI の結果を確認してください。";
    case "reporter":
      return "報告者への質問と最新の回答を確認してください。";
    case "review":
      return "PR の変更内容と検証結果、未解決の指摘を確認してください。";
    case "closed":
      if (job.hold === "human-closed") {
        return "再発や追加情報があれば担当者に再開を提案してください。自動では再開しません。";
      }
      return "再発していれば、対象の版と再現手順を確認してください。";
  }
}
