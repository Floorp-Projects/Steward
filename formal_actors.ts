// Independent, issue-scoped mapping supplied by operations, never by PR code.
// Local source handles may overlap between roles. Only opaque actor keys
// participate in the independence decision and the persisted provenance.
type Role = "implementer" | "verification" | "review";
export interface ActorDirectory {
  issue: number;
  revision: string;
  expiresAt: number; // UTC milliseconds
  bindings: { role: Role; handle: string; actor: string }[];
}
function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error("Unconfirmed QA actor mapping");
}
const alias = (s: string) =>
  typeof s === "string" && /^[\w.:-]{1,128}$/.test(s);
export async function actorIndex(
  issue: number,
  directory: ActorDirectory | null,
) {
  ensure(
    directory && directory.issue === issue && alias(directory.revision) &&
      Number.isSafeInteger(directory.expiresAt) &&
      directory.expiresAt > Date.now() &&
      Array.isArray(directory.bindings) && directory.bindings.length,
  );
  const expires = directory.expiresAt;
  const map = new Map<string, string>();
  for (const { role, handle, actor } of directory.bindings) {
    ensure(
      ["implementer", "verification", "review"].includes(role) &&
        alias(handle) && alias(actor),
    );
    const key = role + "/" + handle;
    ensure(!map.has(key));
    map.set(key, actor);
  }
  // A renewal alone does not invalidate a decision. Reassignment, a policy
  // revision or a dropped alias changes the signed decision context.
  const body = JSON.stringify([
    issue,
    directory.revision,
    [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ]);
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  return {
    expires,
    digest: "sha256:" + new Uint8Array(hash).toHex(),
    resolve(role: Role, handle: string) {
      ensure(Date.now() < expires && alias(handle));
      const actor = map.get(role + "/" + handle);
      ensure(actor);
      return actor;
    },
  };
}
