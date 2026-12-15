import {
  confirmStoppedTransfer,
  recordDiscordArchive,
  reviewDiscordArchives,
} from "./discord_archive.ts";
import { readInventoryFile } from "./discord_inventory_file.ts";
import { exactFields } from "./unique_json.ts";
import { type Copy, snapshotDigest } from "./snapshot.ts";
import type { Measurements } from "./discord_measurements.ts";

function file(x: unknown): x is Copy {
  return exactFields(x, ["path", "digest"]) && typeof x.path === "string" &&
    !!x.path.trim() && typeof x.digest === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(x.digest);
}
function pair(x: unknown) {
  if (
    !exactFields(x, ["exported", "reviewed"]) || !file(x.exported) ||
    !file(x.reviewed)
  ) return null;
  return { exported: x.exported, reviewed: x.reviewed };
}
function files(x: unknown): x is Measurements {
  return exactFields(x, ["source", "legacy", "candidate"]) && file(x.source) &&
    file(x.legacy) && file(x.candidate);
}

// Do not infer a transfer from an input file. It requires an explicit mode
// and a separate output directory. All inputs are static, trusted copies.
async function run(args: string[]) {
  const [mode, path, digest, directory] = args;
  const review = mode === "review";
  const confirm = mode === "confirm";
  if (
    review || confirm
      ? args.length !== 3
      : args.length !== 4 || !directory.trim() ||
        (mode !== "legacy" && mode !== "steward" && mode !== "measure")
  ) return null;
  const source = { path, digest };
  if (!file(source)) return null;
  const plan = readInventoryFile(source);
  if (mode === "measure") {
    if (
      !exactFields(plan, [
        "version",
        "role",
        "inventory",
        "archive",
        "maxBytes",
        "timeoutMs",
      ]) || plan.version !== 1 ||
      !file(plan.inventory) || !file(plan.archive) ||
      typeof plan.maxBytes !== "number" || typeof plan.timeoutMs !== "number" ||
      (plan.role !== "source" && plan.role !== "candidate" &&
        plan.role !== "legacy")
    ) return null;
    return await recordDiscordArchive({
      role: plan.role,
      inventory: plan.inventory,
      archive: plan.archive,
      maxBytes: plan.maxBytes,
      timeoutMs: plan.timeoutMs,
      signal: new AbortController().signal,
    }, directory);
  }
  const fields = [
    "version",
    "queue",
    "delivery",
    "checkpoint",
    "inventories",
    "records",
    "archives",
    "maxBytes",
    "timeoutMs",
  ];
  if (confirm) fields.push("from");
  const hasUnsent = confirm && !!plan && typeof plan === "object" &&
    Object.hasOwn(plan, "unsent");
  if (hasUnsent) fields.push("unsent");
  if (!review) fields.push("progress");
  if (
    !exactFields(plan, fields) || plan.version !== 1 || !file(plan.queue) ||
    !file(plan.delivery) ||
    typeof plan.checkpoint !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(plan.checkpoint) ||
    !files(plan.inventories) || !files(plan.records) || !files(plan.archives) ||
    typeof plan.maxBytes !== "number" || typeof plan.timeoutMs !== "number"
  ) return null;
  const input = {
    queue: plan.queue,
    delivery: plan.delivery,
    checkpoint: plan.checkpoint,
    inventories: plan.inventories,
    records: plan.records,
    archives: plan.archives,
    maxBytes: plan.maxBytes,
    timeoutMs: plan.timeoutMs,
    signal: new AbortController().signal,
  };
  if (review) return await reviewDiscordArchives(input);
  const progress = pair(plan.progress);
  const from = confirm ? plan.from : mode;
  if (!progress || (from !== "legacy" && from !== "steward")) return null;
  if (confirm) {
    const unsent = hasUnsent ? pair(plan.unsent) : undefined;
    if (unsent === null) return null;
    const result = await confirmStoppedTransfer(input, from, progress, unsent);
    return result && snapshotDigest(path) === digest ? result : null;
  }
  return await reviewDiscordArchives(input, {
    directory,
    from,
    progress,
  });
}
if (import.meta.main) {
  const result = await run(Deno.args).catch(() => null);
  if (result) {
    console.log(JSON.stringify(result));
    if ("unsentReviewRequired" in result && result.unsentReviewRequired) {
      Deno.exitCode = 2;
    }
  } else {
    console.error("Discord archive unverified. Keep delivery stopped.");
    Deno.exitCode = 1;
  }
}
