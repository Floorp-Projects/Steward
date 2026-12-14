import { DatabaseSync } from "node:sqlite";
import type { Job, Queue } from "./queue.ts";

type Role = Parameters<Queue["saveSession"]>[1];

function active(q: Queue, job: Job, role: Role) {
  const current = q.get(job.issue);
  if (
    !["triage", "investigate", "implement", "verify", "review"].includes(
      role,
    ) ||
    current?.stage !== "working" || current.attempt !== job.attempt ||
    current.hold || q.mode() !== "running" || q.stopPlan(job) ||
    q.github.restricted(job.issue)
  ) throw Error("Inactive checkpoint");
  const entry = q.sessions().find((s) =>
    s.issue === job.issue && s.role === role
  );
  if (!entry || Number(entry.attempt) > job.attempt) {
    throw Error("Missing role session");
  }
  return entry;
}

// A pause followed by resume can leave the same visible state. Pin both
// revisions and the session in one queue snapshot for the entire digest.
function checkpointView(q: Queue, claim: Job, role: Role) {
  const initial = q.readView(() => ({
    prior: active(q, claim, role),
    revision: q.revision(claim.issue),
    modeRevision: q.modeRevision(),
  }));
  return {
    ...initial,
    recheck: () =>
      q.readView(() => {
        if (
          initial.revision !== q.revision(claim.issue) ||
          initial.modeRevision !== q.modeRevision()
        ) throw Error("Checkpoint authorization changed");
        return active(q, claim, role);
      }),
  };
}

export async function checkpointReference(
  issue: number,
  attempt: number,
  role: Role,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `checkpoint/${issue}/${attempt}/${role}/sha256:${
    new Uint8Array(digest).toHex()
  }`;
}

// Trusted, reviewed bytes only. Never store raw ACP output in this DB.
export class Checkpoints {
  private db: DatabaseSync;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS checkpoints(
      issue INTEGER NOT NULL, attempt INTEGER NOT NULL, role TEXT NOT NULL,
      ref TEXT UNIQUE NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(issue,attempt,role))`);
  }
  close() {
    this.db.close();
  }
  async save(
    q: Queue,
    job: Job,
    role: Role,
    session: string,
    bytes: Uint8Array,
    beforeCommit?: () => void,
  ) {
    const claim = { ...job };
    const { issue, attempt } = claim;
    const { prior, modeRevision, revision, recheck } = checkpointView(
      q,
      claim,
      role,
    );
    if (
      prior.attempt !== attempt || prior.session !== session ||
      !(bytes instanceof Uint8Array) ||
      !bytes.length
    ) {
      throw Error("Invalid checkpoint");
    }
    const copy = new Uint8Array(bytes);
    const ref = await checkpointReference(issue, attempt, role, copy);
    // The digest calculation may have outlived a workspace or approval.
    beforeCommit?.();
    const current = recheck();
    if (
      current.session !== session ||
      (current.ref !== prior.ref && current.ref !== ref)
    ) {
      throw Error("Changed session");
    }
    // Commit bytes before publishing the reference in the independent queue DB.
    // A failed publication can leave an orphan. Only an identical retry can link it.
    this.db.prepare(`INSERT INTO checkpoints VALUES(?,?,?,?,?)
      ON CONFLICT(issue,attempt,role) DO NOTHING`).run(
      issue,
      attempt,
      role,
      ref,
      copy,
    );
    if (
      !this.db.prepare("SELECT 1 FROM checkpoints WHERE ref=? AND bytes=?").get(
        ref,
        copy,
      )
    ) {
      throw Error("Checkpoint conflict");
    }
    beforeCommit?.();
    recheck();
    if (current.ref !== ref) {
      q.saveSession(claim, role, session, ref, false, {
        kind: "checkpoint",
        prior: String(prior.ref),
        revision,
        modeRevision,
      });
    }
    return ref;
  }
  async restore(q: Queue, job: Job, role: Role) {
    const claim = { ...job };
    const { prior: entry, recheck } = checkpointView(q, claim, role);
    const row = this.db.prepare(`SELECT attempt,ref,bytes FROM checkpoints
      WHERE issue=? AND role=? ORDER BY attempt DESC LIMIT 1`).get(
      claim.issue,
      role,
    );
    if (
      !row || row.ref !== entry.ref ||
      Number(row.attempt) > Number(entry.attempt) ||
      !(row.bytes instanceof Uint8Array)
    ) throw Error("Missing checkpoint");
    const bytes = new Uint8Array(row.bytes);
    const ref = await checkpointReference(
      claim.issue,
      Number(row.attempt),
      role,
      bytes,
    );
    const current = recheck();
    if (
      ref !== entry.ref || current.ref !== ref ||
      current.session !== entry.session
    ) {
      throw Error("Checkpoint mismatch");
    }
    return bytes;
  }
}
