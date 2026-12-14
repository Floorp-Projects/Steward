import { statfsSync } from "node:fs";

export type ArchiveCapacity = { maxStoredBytes: number; minFreeBytes: number };

export type FreeBytes = (directory: string) => bigint;
function available(directory: string) {
  const { bavail, bsize } = statfsSync(directory, { bigint: true });
  if (bavail < 0n || bsize <= 0n) throw Error("Unknown free space");
  return bavail * bsize;
}

export function headroom(
  directory: string,
  policy: ArchiveCapacity,
  measure: FreeBytes = available,
) {
  try {
    const free = measure(directory);
    return typeof free === "bigint" && free >= 0n
      ? free - BigInt(policy.minFreeBytes)
      : null;
  } catch {
    return null;
  }
}

export function validCapacity(policy: ArchiveCapacity) {
  return Number.isSafeInteger(policy?.maxStoredBytes) &&
    policy.maxStoredBytes > 0 &&
    Number.isSafeInteger(policy.minFreeBytes) && policy.minFreeBytes >= 0;
}

// Logical bytes for every regular file, including other attempts, unknown
// names and staging. Hard links count per name. Never follow subdirectories.
export function inspectCapacity(
  directory: string,
  policy: ArchiveCapacity,
  measure: FreeBytes = available,
) {
  try {
    if (
      !validCapacity(policy) || !directory.trim() ||
      !Deno.lstatSync(directory).isDirectory
    ) return null;
    let storedBytes = 0, files = 0, stagingBytes = 0;
    for (const entry of Deno.readDirSync(directory)) {
      const info = Deno.lstatSync(directory + "/" + entry.name);
      if (!info.isFile || !Number.isSafeInteger(info.size) || info.size < 0) {
        return null;
      }
      if (entry.name === ".steward-import.lock" && info.size === 0) continue;
      if (entry.name === ".steward-import.part") stagingBytes = info.size;
      storedBytes += info.size;
      if (!Number.isSafeInteger(storedBytes)) return null;
      files++;
    }
    const remaining = headroom(directory, policy, measure);
    if (remaining === null) return null;
    const remainingBytes = Math.max(
      0,
      Math.min(
        policy.maxStoredBytes - storedBytes,
        Number(remaining),
      ),
    );
    return {
      files,
      storedBytes,
      stagingBytes,
      remainingBytes,
      overLimit: storedBytes > policy.maxStoredBytes,
      belowReserve: remaining < 0n,
    };
  } catch {
    return null;
  }
}
export function capacityArgs(max: string, min: string): ArchiveCapacity | null {
  if (!/^[1-9][0-9]*$/.test(max) || !/^(0|[1-9][0-9]*)$/.test(min)) return null;
  const policy = { maxStoredBytes: Number(max), minFreeBytes: Number(min) };
  return validCapacity(policy) ? policy : null;
}
if (import.meta.main) {
  const [dir, max, min] = Deno.args;
  const policy = Deno.args.length === 3 ? capacityArgs(max, min) : null;
  const status = policy && inspectCapacity(dir, policy);
  if (!status) {
    console.error("Archive capacity unavailable.");
    Deno.exitCode = 1;
  } else {
    console.log(JSON.stringify(status));
    if (!status.remainingBytes) Deno.exitCode = 2;
  }
}
