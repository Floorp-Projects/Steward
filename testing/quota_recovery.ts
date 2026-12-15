import { ContractQuota } from "../contract_quota.ts";
import { Queue } from "../queue.ts";
import { eq, signal } from "./signed_case.ts";

// Exit after the read starts and before any response can be stored.
export async function quotaRecovery(path: string, child: boolean) {
  const q = new Queue(path);
  const scope = { contract: "synthetic-recovery", unit: "synthetic-unit" };
  let lose = false;
  try {
    const gate = new ContractQuota({
      ...scope,
      maxAgeMs: 60000,
      read: (nonce) => {
        if (lose) Deno.exit(90);
        const asOf = Date.now();
        return Promise.resolve({
          ...scope,
          nonce,
          asOf,
          expires: asOf + 60000,
          remaining: 1,
          active: true,
          paidFallback: false,
        });
      },
    }, q.contracts);
    if (child) {
      eq(await gate.refresh(signal), true);
      lose = true;
      await gate.refresh(signal);
      throw Error("Expected interruption");
    }
    eq(q.contracts.readStatus(scope)?.state, "pending");
    eq(q.contracts.report(scope)?.outcome, "positive");
    eq(gate.available(), false);
    eq(await gate.refresh(signal), true);
    eq(q.contracts.readStatus(scope), null);
  } finally {
    q.close();
  }
}

// A live process may miss both the failure and the recovery while busy.
// Use the same provider timestamp so only the durable interruption distinguishes them.
export async function quotaInterruption(
  path: string,
  run?: (step: string, code: number) => Promise<void>,
) {
  const q = new Queue(path);
  const scope = { contract: "synthetic-parallel", unit: "synthetic-unit" };
  try {
    const asOf = run ? Date.now() : q.contracts.report(scope)?.observed;
    if (!asOf) throw Error("Missing synthetic entitlement");
    const gate = new ContractQuota({
      ...scope,
      maxAgeMs: 60000,
      read: (nonce) =>
        Promise.resolve({
          ...scope,
          nonce,
          asOf,
          expires: asOf + 60000,
          remaining: 1,
          active: true,
          paidFallback: false,
        }),
    }, q.contracts);
    if (!run) {
      const outage = new ContractQuota({
        ...scope,
        maxAgeMs: 60000,
        read: () => Promise.resolve(null),
      }, q.contracts);
      eq(await outage.refresh(signal), false);
      eq(q.contracts.readStatus(scope)?.state, "failed");
      eq(await gate.refresh(signal), true);
      Deno.exit(93);
    }
    eq(await gate.refresh(signal), true);
    await run("quota-interruption", 93);
    eq(q.contracts.report(scope)?.expired, false);
    eq(q.contracts.readStatus(scope), null);
    eq(gate.available(), false);
    eq(await gate.refresh(signal), true);
  } finally {
    q.close();
  }
}
