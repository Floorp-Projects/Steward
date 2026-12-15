import { parseUniqueJson } from "./unique_json.ts";
import { createHash } from "node:crypto";
import { type Copy, snapshotDigest } from "./snapshot.ts";

export function distinctCopies(inputs: Copy[]) {
  const paths = new Set<string>();
  for (const { path } of inputs) {
    const info = Deno.lstatSync(path);
    if (!info.isFile || (info.nlink !== null && info.nlink !== 1)) return false;
    const real = Deno.realPathSync(path);
    paths.add(Deno.build.os === "windows" ? real.toLowerCase() : real);
  }
  return paths.size === inputs.length;
}

export function readInventoryFile(source: Copy): unknown {
  if (snapshotDigest(source.path) !== source.digest) {
    throw Error("Inventory changed");
  }
  const bytes = Deno.readFileSync(source.path);
  if (
    "sha256:" + createHash("sha256").update(bytes).digest("hex") !==
      source.digest
  ) throw Error("Unexpected inventory");
  return parseUniqueJson(bytes);
}
