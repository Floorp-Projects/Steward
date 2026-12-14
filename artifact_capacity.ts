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

// Logical bytes include other attempts and staging. Count hard links per
// name and reject nested directories. Both readers use identical accounting.
function inventory() {
  let storedBytes = 0, files = 0, stagingBytes = 0;
  return {
    add(name: string, info: Deno.FileInfo) {
      if (!info.isFile || !Number.isSafeInteger(info.size) || info.size < 0) {
        return false;
      }
      if (name === ".steward-import.lock" && info.size === 0) return true;
      if (name === ".steward-import.part") stagingBytes = info.size;
      storedBytes += info.size;
      files++;
      return Number.isSafeInteger(storedBytes);
    },
    result(directory: string, policy: ArchiveCapacity, measure: FreeBytes) {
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
    },
  };
}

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
    const scan = inventory();
    for (const { name } of Deno.readDirSync(directory)) {
      if (!scan.add(name, Deno.lstatSync(directory + "/" + name))) return null;
    }
    return scan.result(directory, policy, measure);
  } catch {
    return null;
  }
}

export type CapacityWatch = ArchiveCapacity & {
  directory: string;
  warnBytes: number;
  measure?: FreeBytes;
};

// Read-only, advisory. Do not take the importer's lock or block other sweeps
// on a synchronous scan of the entire archive. Import checks remain mandatory
// when the writer's capacity policy is configured.
export function capacityWatch(config: CapacityWatch, signal: AbortSignal) {
  const { directory, warnBytes, measure = available, ...policy } = config;
  if (
    !validCapacity(policy) || !directory.trim() ||
    !Number.isSafeInteger(warnBytes) || warnBytes < 1 ||
    warnBytes > policy.maxStoredBytes || typeof measure !== "function"
  ) throw Error("Invalid archive observation");
  return async () => {
    if (signal.aborted || !(await Deno.lstat(directory)).isDirectory) {
      return "unavailable" as const;
    }
    const scan = inventory();
    for await (const { name } of Deno.readDir(directory)) {
      if (
        signal.aborted ||
        !scan.add(name, await Deno.lstat(directory + "/" + name))
      ) return "unavailable" as const;
    }
    if (signal.aborted) return "unavailable" as const;
    const status = scan.result(directory, policy, measure);
    if (!status) return "unavailable" as const;
    if (!status.remainingBytes) return "capacityFull" as const;
    if (status.remainingBytes <= warnBytes) return "capacityLow" as const;
    return "capacityOk" as const;
  };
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
