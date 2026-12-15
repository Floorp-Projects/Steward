import { REPO } from "../queue.ts";
import {
  previewPublication,
  type Publication,
  type PublicationTarget,
} from "../github_pull_request.ts";
import type { Operation } from "../outbox.ts";
import type { DatabaseSync } from "node:sqlite";
export const sha = "a".repeat(40);
export const base = {
  os: "Windows",
  version: "1.2",
  steps: ["タブを固定", "再起動"],
  actual: "固定が解除",
  expected: "固定を維持",
  impact: "internal impact",
  reproduced: true,
  before: "失敗",
  criteria: ["固定を維持", "通常のタブは変更しない"],
};
export const proposal = {
  cause: "復元漏れ",
  fix: "保存済みの状態を復元",
  after: "再現せず",
  risks: "他 OS 未検証",
  regression: "test/tabs",
  sha,
  approaches: [{
    plan: "internal plan",
    accepted: true,
    reason: "internal reason",
    decidedBy: "internal actor",
  }],
};
export const target: PublicationTarget = {
  repo: REPO,
  issue: 1,
  issueUpdatedAt: "2026-12-01T12:00:00Z",
  base: "main",
  sha,
  previousReceipt: null,
  publicLinks: {
    approved: true,
    site: "example",
    jira: "TEST-3",
    space: "TEST",
    page: 4,
  },
};
export const op: Operation = {
  id: 10,
  issue: 1,
  target: "github",
  event: "qa",
  tries: 1,
  generation: 0,
  uncertain: true,
  payload: JSON.stringify({ job: { sha }, summary: { ...base, ...proposal } }),
};
export const key = "Floorp/github/1/10";
export const api = "https://api.github.com/repos/" + REPO;

export async function approve(
  operation: Operation,
  input: PublicationTarget,
): Promise<Publication> {
  const reviewed = structuredClone(input);
  const preview = await previewPublication(operation, reviewed);
  return { ...reviewed, approvedDigest: preview.digest };
}

export function seedBranch(db: DatabaseSync) {
  db.prepare("INSERT INTO jobs(issue,stage,backlog,sha) VALUES(1,'qa',0,?)")
    .run(sha);
  db.prepare(
    "INSERT INTO operations(id,issue,target,event,payload) VALUES(10,1,'github','qa',?)",
  ).run(op.payload);
}
export function branchIssue() {
  return Promise.resolve(
    Response.json({
      number: 1,
      state: "open",
      assignees: [],
      user: { type: "User" },
      repository_url: api,
      updated_at: target.issueUpdatedAt,
    }),
  );
}
