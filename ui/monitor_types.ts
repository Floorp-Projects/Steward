export const monitorKeys = [
  "worker",
  "backlog",
  "openings",
  "answers",
  "formal",
  "aging",
  "github",
  "transitions",
  "reassessments",
  "discord",
  "discordInbox",
  "discordThreads",
  "jira",
  "confluence",
] as const;
export const monitorResults = [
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
      phase: "unfinished" | "overdue" | "scheduled" | "stopped";
      started: number;
      stopped: number | null;
      intervalMs: number;
      lastAt: number | null;
      result: MonitorResult | null;
    }
  );
