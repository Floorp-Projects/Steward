export const workspaceStopLabels = {
  profile: "作業環境の設定が承認内容と一致しません",
  network: "禁止された通信を検出しました",
  resource: "資源の使用上限を超えました",
  measurement: "資源の使用状況を確認できません",
  deadline: "作業時間の上限を超えました",
  preparationTimeout: "担当の準備が時間内に完了しませんでした",
  executionTimeout: "担当の作業が時間内に完了しませんでした",
  ownership: "作業環境の管理状態を確認できません",
  restore: "保存済みの変更の復元を確認できませんでした",
  start: "作業環境の起動を確認できませんでした",
  lost: "作業環境の管理プロセスとの連携が失われました",
};
export type WorkspaceStop = keyof typeof workspaceStopLabels;

export const retirementWaitLabels = {
  inventory: "終了対象の作業環境を照合できませんでした。",
  receipt: "終了・削除の証明を確認できませんでした。",
  empty: "削除後に作業環境が残っていないことを確認できませんでした。",
  release: "終了の記録を作業キューに反映できませんでした。",
};
export type RetirementWait = keyof typeof retirementWaitLabels;
