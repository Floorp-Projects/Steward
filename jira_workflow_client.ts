import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import { exactFields } from "./unique_json.ts";
import type { JiraIntent, JiraWorkflow } from "./jira_workflow.ts";

const numeric = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);
const intentFields = [
  "issue",
  "operation",
  "scope",
  "task",
  "key",
  "approval",
  "revision",
  "stage",
  "receipt",
  "version",
  "from",
  "to",
  "transition",
  "dispatch",
  "authority",
];

// Requires a service that atomically compares the reviewed version and
// transition, and journals the dispatch even when its reply is lost.
// Never substitute an unconditional Jira REST update for this operation.
export function jiraWorkflowClient(
  origin: string,
  scope: string,
  reviewed: JiraWorkflow["reviewed"],
  request: AuthorityRequest,
  readTimeoutMs = 10000,
): JiraWorkflow {
  if (
    !/^[0-9a-f]{64}$/.test(scope) || readTimeoutMs > 10000 ||
    typeof request !== "function"
  ) throw Error("Invalid workflow configuration");
  const exchange = authorityJson(origin, readTimeoutMs, request);
  const base = "/v1/jira/" + scope;
  const workflow: JiraWorkflow = {
    authority: origin,
    guarantee: "compare-and-transition",
    reviewed,
    readTimeoutMs,
    async read(task, signal) {
      if (task.scope !== scope || !numeric(task.task)) return null;
      const nonce = crypto.randomUUID();
      const row = await exchange(base + "/tasks/" + task.task, signal, {
        nonce,
      });
      if (
        !exactFields(row, [
          "nonce",
          "scope",
          "task",
          "key",
          "version",
          "status",
          "available",
        ]) || row.nonce !== nonce || row.scope !== scope ||
        row.task !== task.task || row.key !== task.key ||
        typeof row.version !== "string" || !numeric(row.status) ||
        !Array.isArray(row.available)
      ) return null;
      const seen = new Set<string>();
      const available = [];
      for (const t of row.available) {
        if (
          !exactFields(t, ["id", "to"]) || !numeric(t.id) || !numeric(t.to) ||
          seen.has(t.id)
        ) return null;
        seen.add(t.id);
        available.push({ id: t.id, to: t.to });
      }
      return { ...task, status: row.status, version: row.version, available };
    },
    async transitionIfUnchanged(intent, signal) {
      if (intent.scope !== scope || intent.authority !== origin) {
        throw Error("Workflow scope mismatch");
      }
      // The POST response never confirms a write. Only lookup can do that.
      await exchange(base + "/transitions", signal, { data: { intent } });
    },
    async lookup(dispatch, signal) {
      const parts =
        /^Floorp\/jira-transition\/([1-9][0-9]{0,15})\/([1-9][0-9]{0,15})$/
          .exec(dispatch);
      if (!parts) return null;
      const nonce = crypto.randomUUID();
      const row = await exchange(
        base + "/transitions/" + parts[1] + "/" + parts[2],
        signal,
        { nonce },
      );
      if (
        !exactFields(row, ["nonce", "kind", "intent", "event", "version"]) ||
        row.nonce !== nonce ||
        (row.kind !== "transitioned" && row.kind !== "fenced-absent") ||
        typeof row.event !== "string" || typeof row.version !== "string" ||
        !exactFields(row.intent, intentFields) || row.intent.scope !== scope ||
        row.intent.authority !== origin || row.intent.dispatch !== dispatch ||
        row.intent.issue !== Number(parts[1]) ||
        row.intent.operation !== Number(parts[2])
      ) return null;
      // reconcileWorkflow compares every field against the durable claim.
      return {
        kind: row.kind,
        event: row.event,
        version: row.version,
        intent: row.intent as JiraIntent,
      };
    },
  };
  return Object.freeze(workflow);
}
