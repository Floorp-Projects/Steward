import { createHash } from "node:crypto";

// For a detached single-file SQLite copy in an isolated, static directory.
// The expected hash must come from the independent backup inventory.
export function snapshotDigest(path: string) {
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    try {
      Deno.lstatSync(path + suffix);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e;
    }
    throw Error("Not a standalone snapshot");
  }
  return regularFileDigest(path);
}

export function regularFileDigest(path: string) {
  const info = Deno.lstatSync(path);
  if (!info.isFile) throw Error("Expected a regular file");
  using f = Deno.openSync(path, { read: true });
  const opened = f.statSync();
  if (!opened.isFile || opened.size !== info.size) throw Error("File changed");
  const hash = createHash("sha256"), buffer = new Uint8Array(65536);
  let total = 0;
  for (let n = f.readSync(buffer); n !== null; n = f.readSync(buffer)) {
    total += n;
    if (!n || total > opened.size) throw Error("File changed");
    hash.update(buffer.subarray(0, n));
  }
  if (total !== opened.size) throw Error("File changed");
  return "sha256:" + hash.digest("hex");
}
