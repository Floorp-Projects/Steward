import { artifactOrigins } from "./artifact_origins.ts";
import {
  type ArchiveCapacity,
  capacityArgs,
  type FreeBytes,
  headroom,
  inspectCapacity,
  validCapacity,
} from "./artifact_capacity.ts";
import { DatabaseSync } from "node:sqlite";
import {
  type Copy,
  regularFileDigest,
  snapshotDigest,
  verified,
} from "./snapshot.ts";

export type Target = {
  repository: number;
  run: number;
  attempt: number;
  maxBytes: number;
  capacity?: ArchiveCapacity;
  timeoutMs?: number;
};
type Entry = { id: number; bytes: number; digest: string };
type Source = (
  id: number,
  signal: AbortSignal,
  bytes: number,
) => Promise<ReadableStream<Uint8Array> | null>;
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

// Use an independently hashed, detached queue. Do not initialize a Queue or
// accept file names, byte counts or checksums from the incoming directory.
function selected(copy: Copy, target: Target) {
  const { repository, run, attempt, maxBytes } = target;
  if (
    ![repository, run, attempt, maxBytes].every(positive) ||
    !/^sha256:[a-f0-9]{64}$/.test(copy.digest) ||
    snapshotDigest(copy.path) !== copy.digest
  ) return null;
  const db = new DatabaseSync(copy.path, { readOnly: true });
  try {
    if (!verified(db)) return null;
    const rows = db.prepare(
      `SELECT artifact AS id,bytes,digest,sha,workflow,head_repository FROM github_artifact_origins
   WHERE repository=? AND run=? AND attempt=? ORDER BY artifact LIMIT 101`,
    ).all(repository, run, attempt);
    if (!rows.length || rows.length > 100) return null;
    const entries: Entry[] = [];
    let remaining = maxBytes;
    for (const { id, bytes, digest, sha, workflow, head_repository } of rows) {
      if (
        !positive(id) || !positive(bytes) || bytes > remaining ||
        typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest) ||
        typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha) ||
        !positive(workflow) || !positive(head_repository) ||
        sha !== rows[0].sha || workflow !== rows[0].workflow ||
        head_repository !== rows[0].head_repository
      ) return null;
      entries.push({ id, bytes, digest });
      remaining -= bytes;
    }
    // Publication uses a flat ID namespace. Apply the same cross-repository
    // ambiguity check as historical review before opening any source.
    const bound = artifactOrigins(
      db,
      new Map(entries.map((e) => [e.id, e.digest])),
      { runId: run, attempt, sha: String(rows[0].sha) },
    );
    if (bound?.origins.size !== entries.length) return null;
    return snapshotDigest(copy.path) === copy.digest ? entries : null;
  } finally {
    db.close();
  }
}

function existing(path: string, entry: Entry) {
  let info;
  try {
    info = Deno.lstatSync(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  return info.isFile && info.size === entry.bytes &&
      regularFileDigest(path) === entry.digest
    ? "existing"
    : "conflict";
}

async function stage(
  stream: ReadableStream<Uint8Array>,
  output: Deno.FsFile,
  entry: Entry,
  signal: AbortSignal,
  fits: (bytes: number) => boolean,
) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let complete = false;
  try {
    let left = entry.bytes;
    let allowance = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (
        !(value instanceof Uint8Array) || !value.length || value.length > left
      ) return false;
      for (let offset = 0; offset < value.length;) {
        signal.throwIfAborted();
        // Recheck after waiting for the provider, then at most 64 KiB
        // between volume readings even for a single very large chunk.
        if (!allowance) {
          if (!fits(left)) return "capacityHeld";
          allowance = Math.min(left, 65536);
        }
        const piece = value.subarray(offset, offset + allowance);
        let at = 0;
        while (at < piece.length) {
          const n = await output.write(piece.subarray(at));
          if (!n) return false;
          at += n;
        }
        offset += piece.length;
        left -= piece.length;
        allowance -= piece.length;
      }
    }
    complete = true;
    if (left !== 0) return false;
    await output.sync();
    return !signal.aborted;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

// A provider may ignore cancellation before returning its first byte. Do
// not retain the writer lock or expose the temporary file to a late result.
async function openSource(read: Source, entry: Entry, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<null>();
  const abort = () => stopped.resolve(null);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const pending = read(entry.id, signal, entry.bytes).then((stream) => {
      if (!signal.aborted) return stream;
      if (stream) void stream.cancel().catch(() => {});
      return null;
    });
    return await Promise.race([pending, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function collectOne(
  directory: string,
  entry: Entry,
  read: Source,
  signal: AbortSignal,
  expiresAt: number,
  capacity?: ArchiveCapacity,
  measure?: FreeBytes,
) {
  const final = directory + "/" + entry.id + ".zip";
  const prior = existing(final, entry);
  if (prior) return prior;
  if (capacity) {
    const before = inspectCapacity(directory, capacity, measure);
    if (!before || before.remainingBytes < entry.bytes) return "capacityHeld";
  }
  const temp = directory + "/.steward-import.part";
  let created = false;
  try {
    {
      using output = await Deno.open(temp, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      created = true;
      signal.throwIfAborted();
      if (performance.now() >= expiresAt) return "unavailable";
      const stream = await openSource(read, entry, signal);
      if (!stream) return "unavailable";
      const result = await stage(stream, output, entry, signal, (left) => {
        if (!capacity) return true;
        const space = headroom(directory, capacity, measure);
        return space !== null && space >= BigInt(left);
      });
      if (result !== true) {
        return result === "capacityHeld" ? result : "unavailable";
      }
    }
    // Verify the bytes on disk after closing the writer.
    if (existing(temp, entry) !== "existing") return "unavailable";
    if (capacity) {
      const after = inspectCapacity(directory, capacity, measure);
      if (
        !after || after.stagingBytes !== entry.bytes || after.overLimit ||
        after.belowReserve
      ) return "capacityHeld";
    }
    // A link publishes the completed file without replacing a concurrent
    // winner. A filesystem without this guarantee cannot publish an archive.
    signal.throwIfAborted();
    // Synchronous verification can outlast a deadline without yielding to timers.
    if (performance.now() >= expiresAt) return "unavailable";
    try {
      Deno.linkSync(temp, final);
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
      return existing(final, entry) ?? "unavailable";
    }
    return "stored";
  } finally {
    if (created) await Deno.remove(temp);
  }
}

export async function collectArtifacts(
  copy: Copy,
  target: Target,
  directory: string,
  read: Source,
  signal: AbortSignal,
  measure?: FreeBytes,
) {
  try {
    if (
      signal.aborted || !directory.trim() ||
      !Deno.lstatSync(directory).isDirectory
    ) return null;
    const capacity = target.capacity === undefined
      ? undefined
      : { ...target.capacity };
    if (capacity && !validCapacity(capacity)) return null;
    const { timeoutMs } = target;
    if (
      timeoutMs !== undefined &&
      (!positive(timeoutMs) || timeoutMs > 2147483647)
    ) return null;
    const entries = selected(copy, target);
    if (!entries) return null;
    // A dedicated directory has exactly one writer. Process death releases
    // the OS lock. Unlink the reserved staging name before starting over:
    // a crash just after publication can leave it linked to a final file.
    using lock = Deno.openSync(directory + "/.steward-import.lock", {
      write: true,
      create: true,
      mode: 0o600,
    });
    if (!lock.tryLockSync(true)) return null;
    const stale = directory + "/.steward-import.part";
    try {
      if (!Deno.lstatSync(stale).isFile) return null;
      Deno.removeSync(stale);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    const counts = {
      stored: 0,
      existing: 0,
      conflict: 0,
      unavailable: 0,
      capacityHeld: 0,
      releaseAllowed: false as const,
    };
    for (const entry of entries) {
      if (signal.aborted) return null;
      const expiresAt = performance.now() + (timeoutMs ?? Infinity);
      const controller = new AbortController();
      const timer = timeoutMs === undefined
        ? undefined
        : setTimeout(() => controller.abort(), timeoutMs);
      try {
        const state = await collectOne(
          directory,
          entry,
          read,
          timer === undefined
            ? signal
            : AbortSignal.any([signal, controller.signal]),
          expiresAt,
          capacity,
          measure,
        );
        if (state === "capacityHeld") counts.unavailable++;
        counts[state]++;
      } catch {
        counts.unavailable++;
      } finally {
        clearTimeout(timer);
      }
    }
    return signal.aborted ? null : counts;
  } catch {
    return null;
  }
}

export function incomingFiles(directory: string) {
  return async (id: number, signal: AbortSignal) => {
    if (
      !directory.trim() || !positive(id) ||
      !(await Deno.lstat(directory)).isDirectory
    ) return null;
    const path = directory + "/" + id + ".zip";
    if (!(await Deno.lstat(path)).isFile) return null;
    signal.throwIfAborted();
    const file = await Deno.open(path, { read: true });
    try {
      if (!(await file.stat()).isFile) {
        throw Error("Expected a regular archive");
      }
      return file.readable;
    } catch (e) {
      file.close();
      throw e;
    }
  };
}

export function intakeArgs(args: string[]) {
  const [path, digest, repo, run, attempt, limit, input, output, max, min] =
    args;
  const capacity = args.length === 8 ? undefined : capacityArgs(max, min);
  if (
    ![8, 10].includes(args.length) || capacity === null ||
    ![repo, run, attempt, limit].every((s) => /^[1-9]\d*$/.test(s))
  ) return null;
  return {
    copy: { path, digest },
    target: {
      repository: Number(repo),
      run: Number(run),
      attempt: Number(attempt),
      maxBytes: Number(limit),
      capacity,
    },
    input,
    output,
  };
}

export function reportIntake(
  result: Awaited<ReturnType<typeof collectArtifacts>>,
) {
  if (result) console.log(JSON.stringify(result));
  else console.error("Archive intake unconfirmed.");
  if (!result || result.conflict || result.unavailable) Deno.exitCode = 1;
}

if (import.meta.main) {
  const args = intakeArgs(Deno.args);
  reportIntake(
    args &&
      await collectArtifacts(
        args.copy,
        args.target,
        args.output,
        incomingFiles(args.input),
        new AbortController().signal,
      ),
  );
}
