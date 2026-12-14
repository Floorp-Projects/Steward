export const workspaceStopLabels = {
  profile: "作業環境の設定が承認内容と一致しません",
  network: "禁止された通信を検出しました",
  resource: "資源の使用上限を超えました",
  measurement: "資源の使用状況を確認できません",
  deadline: "作業時間の上限を超えました",
  ownership: "作業環境の管理状態を確認できません",
  lost: "作業環境の管理プロセスとの連携が失われました",
};
export type WorkspaceStop = keyof typeof workspaceStopLabels;
