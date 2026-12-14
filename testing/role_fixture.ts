import type { Transport } from "../acp.ts";
import { sample } from "../demo.ts";
import type { RoleDriver, RoleEvidence } from "../role_flow.ts";
import type { Role } from "../role_ledger.ts";

export const baseline = {
  os: "Windows",
  version: "mock-1",
  steps: ["reload"],
  actual: "missing",
  expected: "retained",
  impact: "repeat setup",
  reproduced: true,
  before: "failed before change",
  criteria: ["saved", "no duplicates"],
};
export const proposal = {
  sha: sample.sha,
  cause: "lost state",
  fix: "restore tabs",
  after: "restored",
  risks: "other platforms",
  regression: "pinned-tabs",
  approaches: [{
    plan: "restore",
    accepted: true,
    reason: "preserve",
    decidedBy: "operator",
  }],
};
export const modelOutput = "synthetic-model-only";
export const report = "synthetic-untrusted-report";
export type Request = Parameters<RoleDriver["inspect"]>[0];

export function evidence(request: Request): RoleEvidence {
  const proof = { ...request, receipt: request.run + "/" + request.role };
  switch (request.role) {
    case "triage":
      return { ...proof, role: request.role, outcome: "eligible" };
    case "investigate":
      return {
        ...proof,
        role: request.role,
        outcome: "investigated",
        specification: "spec/7",
        implementation: "file/7",
        baseline,
      };
    case "implement":
      return {
        ...proof,
        role: request.role,
        outcome: "changed",
        sha: sample.sha,
        diff: "synthetic diff",
      };
    case "verify":
      return {
        ...proof,
        role: request.role,
        outcome: "verified",
        passed: baseline.criteria,
        regressionPassed: true,
        evidence: "regression result",
      };
    case "review":
      return {
        ...proof,
        role: request.role,
        outcome: "approved",
        unresolvedMajor: 0,
        proposal,
      };
  }
}

export function fake(
  sessionId: string,
  prompts: string[],
  loaded: string[],
  loadSession = true,
): Transport {
  let pipe!: ReadableStreamDefaultController<Uint8Array>;
  const output = new ReadableStream<Uint8Array>({
    start(c) {
      pipe = c;
    },
  });
  const input = new WritableStream<Uint8Array>({
    write(bytes) {
      const { id, method, params } = JSON.parse(
        new TextDecoder().decode(bytes),
      );
      const send = (frame: object) =>
        pipe.enqueue(new TextEncoder().encode(
          JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n",
        ));
      if (method === "initialize") {
        send({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession },
          },
        });
      }
      if (method === "session/new") send({ id, result: { sessionId } });
      if (method === "session/load") {
        loaded.push(params.sessionId);
        send({ id, result: {} });
      }
      if (method === "session/prompt") {
        prompts.push(params.prompt[0].text);
        send({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: JSON.stringify({
                  outcome: "approved",
                  note: modelOutput,
                  proposal,
                }),
              },
            },
          },
        });
        send({ id, result: { stopReason: "end_turn" } });
      }
    },
  });
  return {
    input,
    output,
    stop() {
      pipe.close();
      return Promise.resolve();
    },
  };
}

export function driverFixture() {
  const openedRoles: Role[] = [], prompts: string[] = [], loaded: string[] = [];
  const requests: Request[] = [];
  const abort = new AbortController();
  const driver: RoleDriver = {
    cwd: "/work",
    report,
    signal: abort.signal,
    checkpoint: "saved",
    actors: { triage: 1, investigate: 2, implement: 3, verify: 4, review: 5 },
    quotaAvailable: () => true,
    open({ role }) {
      openedRoles.push(role);
      return fake("session/" + role, prompts, loaded);
    },
    inspect(request) {
      requests.push(request);
      return Promise.resolve(evidence(request));
    },
  };
  return {
    driver,
    abort,
    openedRoles,
    prompts,
    loaded,
    requests,
  };
}
