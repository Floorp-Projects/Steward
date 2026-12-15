import { authorityJson, type AuthorityRequest } from "./authority_json.ts";
import {
  priorityAxes,
  priorityModel,
  type PriorityRules,
} from "./priority_model.ts";
import type { RankingOptions } from "./priority_monitor.ts";
import { REPO } from "./queue.ts";
import { exactFields, parseUniqueJson } from "./unique_json.ts";

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified priority input");
}
function table(row: unknown) {
  return !!row && typeof row === "object" && !Array.isArray(row);
}
// The pinned value is the canonical model digest, not the JSON file hash.
// Reject unrecognised settings even when the model would ignore them.
export function readRules(path: string) {
  const stat = Deno.lstatSync(path);
  valid(stat.isFile && stat.size > 0 && stat.size <= 1048576);
  const bytes = Deno.readFileSync(path);
  valid(bytes.length === stat.size);
  const raw: unknown = parseUniqueJson(bytes);
  valid(exactFields(raw, ["points", "aging", "minimum"]));
  const { points, aging } = raw;
  valid(
    exactFields(points, priorityAxes) &&
      priorityAxes.every((key) => table(points[key])) &&
      Array.isArray(aging) &&
      aging.every((row) => exactFields(row, ["seconds", "points"])),
  );
  const rules = raw as PriorityRules;
  const model = priorityModel(rules);
  return { rules, digest: model.digest };
}

export function priorityAuthority(options: {
  origin: string;
  authority: string;
  timeoutMs: number;
  limit: number;
  file: string;
  policy: string;
  request: AuthorityRequest;
}): RankingOptions {
  const { origin, authority, timeoutMs, limit, file, policy, request } =
    options;
  valid(
    typeof authority === "string" && /^[\w.:-]{1,128}$/.test(authority) &&
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
  );
  const get = authorityJson(origin, timeoutMs, request);
  const { rules, digest } = readRules(file);
  valid(digest === policy);
  return {
    rules,
    authority,
    limit,
    timeoutMs,
    async read(subject, signal) {
      const { issue } = subject;
      valid(
        subject.policy === digest && Number.isSafeInteger(issue) && issue > 0,
      );
      const nonce = crypto.randomUUID();
      const row = await get("/v1/priorities/" + issue, signal, { nonce });
      valid(
        !signal.aborted &&
          exactFields(row, [
            "authority",
            "nonce",
            "repo",
            "issue",
            "assessment",
          ]) && row.nonce === nonce && row.authority === authority &&
          row.repo === REPO && row.issue === issue,
      );
      const a = row.assessment;
      if (a === null) return null;
      valid(
        exactFields(a, [
          "revision",
          "intakeRevision",
          "modeRevision",
          "policy",
          "record",
          "expires",
          "factors",
        ]),
      );
      const {
        revision,
        intakeRevision,
        modeRevision,
        policy,
        record,
        expires,
        factors,
      } = a;
      valid(
        typeof revision === "number" && typeof intakeRevision === "number" &&
          typeof modeRevision === "number" && typeof policy === "string" &&
          typeof record === "number" && typeof expires === "number" &&
          exactFields(factors, priorityAxes),
      );
      const { severity, impact, frequency, workaround, release } = factors;
      valid(
        typeof severity === "string" && typeof impact === "string" &&
          typeof frequency === "string" && typeof workaround === "string" &&
          typeof release === "string",
      );
      return {
        issue,
        authority,
        revision,
        intakeRevision,
        modeRevision,
        policy,
        record,
        expires,
        factors: { severity, impact, frequency, workaround, release },
      };
    },
  };
}
if (import.meta.main) {
  try {
    valid(Deno.args.length === 1);
    console.log(JSON.stringify({ policy: readRules(Deno.args[0]).digest }));
  } catch {
    console.error("Invalid priority rules.");
    Deno.exitCode = 1;
  }
}
