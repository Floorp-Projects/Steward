export const denialReasons = {
  forbidden: "権限不足",
  stale: "確認後に状態が変更",
  stopping: "作業環境の終了確認中",
  emergency: "緊急停止中",
  duplicate: "同じ指示を受信済み",
  conflict: "実行条件を満たしていません",
} as const;
export type Denial = keyof typeof denialReasons;
export function auditReason(value: unknown): Denial | "applied" | undefined {
  if (value === "applied") return value;
  if (typeof value === "string" && Object.hasOwn(denialReasons, value)) {
    return value as Denial;
  }
}
