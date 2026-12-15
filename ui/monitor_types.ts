export const monitorKeys = [
  "worker",
  "activeIssue",
  "backlog",
  "openings",
  "answers",
  "formal",
  "archive",
  "aging",
  "github",
  "githubReceiver",
  "transitions",
  "reassessments",
  "discord",
  "discordInbox",
  "discordPosts",
  "discordThreads",
  "jira",
  "confluence",
] as const;
export const monitorResults = [
  "intakeErrors",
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
    }
  );
