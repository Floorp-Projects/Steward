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
