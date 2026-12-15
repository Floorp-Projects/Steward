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
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  // JSON.parse keeps the last value for a repeated name. In valid JSON
  // each colon outside strings introduces one object member. Compare the
  // count before and after parsing, including names with Unicode escapes.
  let members = 0;
  const value: unknown = JSON.parse(text, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      members += Object.keys(item).length;
    }
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  if (members !== 0) throw Error("Repeated inventory field");
  return value;
}
