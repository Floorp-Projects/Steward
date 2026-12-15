export const monitorKeys = [
  "worker",
  "activeIssue",
  "backlog",
  "openings",
  "answers",
  "formal",
  "archive",
  "aging",
  "ranking",
  "github",
  "githubReceiver",
  "transitions",
  "reassessments",
  "discord",
  "discordInbox",
  "discordGateway",
  "discordPosts",
  "discordThreads",
  "jira",
  "confluence",
] as const;
export const gatewayResults = [
  "gatewayConnecting",
  "gatewayHeld",
  "gatewayReleased",
  "gatewayWaiting",
  "gatewayDenied",
] as const;
export type GatewayResult = typeof gatewayResults[number];
export const monitorResults = [
  ...gatewayResults,
  "intakeErrors",
  "workspaceUntracked",
  "dispatching",
  "lookupOnly",
  "capacityOk",
  "capacityLow",
  "capacityFull",
  "idle",
  "waiting",
  "processed",
  "unavailable",
  "unconfirmed",
  "suspended",
] as const;
export type MonitorResult = typeof monitorResults[number];
export type MonitorKey = typeof monitorKeys[number];
export type MonitorRow =
  & { key: MonitorKey }
  & (
    | { phase: "unobserved" | "unknown" }
    | {
      phase: "unfinished" | "prolonged" | "overdue" | "scheduled" | "stopped";
      started: number;
      stopped: number | null;
      intervalMs: number;
      lastAt: number | null;
      result: MonitorResult | null;
      rejected?: number | null;
      failed?: number | null;
      recentConflictAt?: number | null;
    }
  );
