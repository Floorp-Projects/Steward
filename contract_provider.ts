import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import type { ContractPolicy, Entitlement } from "./contract_quota.ts";

// One preconfigured contract per origin. Never send account names, balances,
// job details or a purchase instruction. The gate decides whether to run.
export function contractProvider(
  config: Omit<ContractPolicy, "read"> & {
    origin: string;
    timeoutMs: number;
    request?: AuthorityRequest;
  },
): ContractPolicy {
  const { contract, unit, maxAgeMs, origin, timeoutMs, request } = config;
  if (
    typeof contract !== "string" || !contract.trim() ||
    typeof unit !== "string" || !unit.trim() ||
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 2147483647
  ) throw Error("Invalid contract provider");
  const get = authorityJson(origin, timeoutMs, request);
  return {
    contract,
    unit,
    maxAgeMs,
    async read(nonce, signal) {
      if (
        !/^[0-9a-f]{8}-[a-f0-9]{4}-4[0-9a-f]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
          .test(nonce)
      ) return null;
      const value = await get("/v1/entitlement", signal, { nonce });
      if (
        !value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 8
      ) return null;
      const e = value as Partial<Entitlement>;
      if (
        e.contract !== contract || e.unit !== unit || e.nonce !== nonce ||
        !Number.isSafeInteger(e.asOf) || !Number.isSafeInteger(e.expires) ||
        typeof e.active !== "boolean" || typeof e.paidFallback !== "boolean" ||
        !Number.isFinite(e.remaining)
      ) return null;
      return e as Entitlement;
    },
  };
}
