export const serviceNames = {
  github: "GitHub",
  jira: "Jira",
  confluence: "Confluence",
  discord: "Discord",
};
export const deliveryEvents = {
  backlog: "既存案件の受付",
  opened: "受付",
  claimed: "作業開始",
  baseline: "調査記録",
  proposal: "変更記録",
  priority: "優先度",
  qa: "QA・変更提出",
  result: "検証結果",
  reporter: "報告者への質問",
  blocked: "保留",
  reply: "返信",
  knowledge: "機能別の記録",
  closed: "完了",
  reopened: "再開",
  resumed: "再着手",
  failure: "失敗",
  aging: "滞留",
  handoff: "引き継ぎ",
  "tracking-link": "Jira・Confluence の相互リンク",
  "intake-reviewed": "受付の再審査",
  "human-closed": "担当者による終了",
  "human-reopened": "担当者による再開",
  "reopen-proposed": "再開の提案",
  "review-change": "レビュー後の再調査",
  "check-rerun": "CI の再実行",
  head: "変更の検出",
  expect: "検証の予約",
  session: "作業セッションの記録",
  reinvestigate: "再調査の依頼",
  other: "進捗・連携",
};
export type DeliveryException = {
  issue: number;
  reservation: number;
  target: keyof typeof serviceNames;
  kind: keyof typeof deliveryEvents;
  state: "uncertain" | "withdrawn" | "exhausted";
  tries: number;
  revision: number;
  source?: string;
};
