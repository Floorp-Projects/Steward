import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import {
  type Copy,
  regularFileDigest,
  snapshotDigest,
  verified,
} from "./snapshot.ts";

type Target = {
  repository: number;
  run: number;
  attempt: number;
  maxBytes: number;
};
type Entry = { id: number; bytes: number; digest: string };
type Source = (
  id: number,
  signal: AbortSignal,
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
) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let complete = false;
  try {
    const hash = createHash("sha256");
    let left = entry.bytes;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (
        !(value instanceof Uint8Array) || !value.length || value.length > left
      ) return false;
      left -= value.length;
      for (let offset = 0; offset < value.length;) {
        signal.throwIfAborted();
        const piece = value.slice(offset, offset + 65536);
        hash.update(piece);
        let at = 0;
        while (at < piece.length) {
          const n = await output.write(piece.subarray(at));
          if (!n) return false;
          at += n;
        }
        offset += piece.length;
      }
    }
    complete = true;
    if (left !== 0 || "sha256:" + hash.digest("hex") !== entry.digest) {
      return false;
    }
    await output.sync();
    return !signal.aborted;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function collectOne(
  directory: string,
  entry: Entry,
  read: Source,
  signal: AbortSignal,
) {
  const final = directory + "/" + entry.id + ".zip";
  const prior = existing(final, entry);
  if (prior) return prior;
  const temp = directory + "/.steward-" + crypto.randomUUID() + ".part";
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
      const stream = await read(entry.id, signal);
      if (!stream || !await stage(stream, output, entry, signal)) {
        return "unavailable";
      }
    }
    // A link publishes the completed file without replacing a concurrent
    // winner. A filesystem without this guarantee cannot publish an archive.
    signal.throwIfAborted();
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
) {
  try {
    if (
      signal.aborted || !directory.trim() ||
      !Deno.lstatSync(directory).isDirectory
    ) return null;
    const entries = selected(copy, target);
    if (!entries) return null;
    const counts = {
      stored: 0,
      existing: 0,
      conflict: 0,
      unavailable: 0,
      releaseAllowed: false as const,
    };
    for (const entry of entries) {
      if (signal.aborted) return null;
      try {
        const state = await collectOne(directory, entry, read, signal);
        counts[state]++;
      } catch {
        counts.unavailable++;
      }
    }
    return signal.aborted ? null : counts;
  } catch {
    return null;
  }
}

export function incomingFiles(directory: string): Source {
  return async (id, signal) => {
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

if (import.meta.main) {
  const [path, digest, repo, run, attempt, limit, input, output] = Deno.args;
  const result =
    Deno.args.length === 8 && [repo, run, attempt, limit].every((s) =>
        /^[1-9]\d*$/.test(s)
      )
      ? await collectArtifacts(
        { path, digest },
        {
          repository: Number(repo),
          run: Number(run),
          attempt: Number(attempt),
          maxBytes: Number(limit),
        },
        output,
        incomingFiles(input),
        new AbortController().signal,
      )
      : null;
  if (result) console.log(JSON.stringify(result));
  else console.error("Archive intake unconfirmed.");
  if (!result || result.conflict || result.unavailable) Deno.exitCode = 1;
}
