import { DatabaseSync } from "node:sqlite";
import type { Measurements } from "../discord_measurements.ts";
import { snapshotDigest } from "../snapshot.ts";
import { createHash } from "node:crypto";
import fixture from "../legacy.synthetic.json" with { type: "json" };

// Detached, synthetic-only producer. Build expected records independently
// of the archive reader so a wrong or missing byte cannot self-certify.
export function syntheticArchives(
  dir: string,
  inputs: Measurements,
  empty = false,
) {
  const build = (role: keyof Measurements) => {
    const inventory = inputs[role].digest;
    const file = dir + "/" + role + "-archive.sqlite";
    const db = new DatabaseSync(file);
    const entries = [];
    let total = 0;
    try {
      db.exec(
        `CREATE TABLE archive_meta(version INTEGER,role TEXT,inventory TEXT);
 CREATE TABLE archive_items(issue INTEGER,ref TEXT PRIMARY KEY,size INTEGER);
 CREATE TABLE archive_chunks(ref TEXT,position INTEGER,body BLOB,PRIMARY KEY(ref,position));`,
      );
      db.prepare("INSERT INTO archive_meta VALUES(1,?,?)").run(role, inventory);
      if (!empty) {
        for (const row of fixture.legacy.threads) {
          for (
            const ref of [
              ...row.reports,
              ...row.requests.map((x) => x.id),
              ...row.replies.map((x) => x.id),
            ]
          ) {
            const bytes = ref === "report-1"
              ? new Uint8Array(65538).fill(255)
              : ref === "report-2"
              ? new Uint8Array()
              : new TextEncoder().encode("synthetic:" + ref);
            total += bytes.length;
            entries.push({
              issue: row.issue,
              id: ref,
              size: bytes.length,
              digest: "sha256:" +
                createHash("sha256").update(bytes).digest("hex"),
            });
            db.prepare("INSERT INTO archive_items VALUES(?,?,?)").run(
              row.issue,
              ref,
              bytes.length,
            );
            const step = role === "legacy" ? 32768 : 65536;
            for (let i = 0; i < bytes.length; i += step) {
              db.prepare("INSERT INTO archive_chunks VALUES(?,?,?)").run(
                ref,
                i / step,
                bytes.subarray(i, i + step),
              );
            }
          }
        }
      }
    } finally {
      db.close();
    }
    const path = dir + "/" + role + "-record.json";
    Deno.writeTextFileSync(
      path,
      JSON.stringify({ version: 1, role, inventory, entries }),
    );
    return {
      record: { path, digest: snapshotDigest(path) },
      archive: { path: file, digest: snapshotDigest(file) },
      total,
    };
  };
  const source = build("source"),
    legacy = build("legacy"),
    candidate = build("candidate");
  return {
    records: {
      source: source.record,
      legacy: legacy.record,
      candidate: candidate.record,
    },
    archives: {
      source: source.archive,
      legacy: legacy.archive,
      candidate: candidate.archive,
    },
    maxBytes: source.total,
  };
}
