import { google } from "./controls.ts";

type Principal = NonNullable<ReturnType<typeof google>>;
export type WorkspaceKey = JsonWebKey & { kid: string };

export interface WorkspaceLogin {
  audience: string;
  // The server binds this challenge to this browser's login before redirect.
  nonce: string;
  // Atomically consume the matching, unexpired login exactly once.
  consumeNonce: (nonce: string) => boolean;
  // A trusted issuer's current public keys. No token field selects a key source.
  keys: () => readonly WorkspaceKey[] | Promise<readonly WorkspaceKey[]>;
  directory: Parameters<typeof google>[2];
}

const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const urlEncoding = { alphabet: "base64url" } as const;

function decode(part: string) {
  const bytes = Uint8Array.fromBase64(part, urlEncoding);
  if (bytes.toBase64({ ...urlEncoding, omitPadding: true }) !== part) {
    throw Error("Invalid encoding");
  }
  return bytes;
}

function object(part: string): Record<string, unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(decode(part));
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("Invalid object");
  }
  return value;
}

async function publicKey(header: string, keys: WorkspaceLogin["keys"]) {
  const h = object(header);
  if (
    h.alg !== "RS256" || (h.typ !== undefined && h.typ !== "JWT") ||
    typeof h.kid !== "string" || !h.kid.trim() ||
    Object.keys(h).some((k) => !["alg", "kid", "typ"].includes(k))
  ) return null;
  const matches = (await keys()).filter((k) => k.kid === h.kid);
  const key = matches[0];
  if (
    matches.length !== 1 || key.kty !== "RSA" || "d" in key ||
    (key.alg !== undefined && key.alg !== "RS256") ||
    (key.use !== undefined && key.use !== "sig")
  ) return null;
  const imported = await crypto.subtle.importKey(
    "jwk",
    key,
    algorithm,
    false,
    ["verify"],
  );
  return (imported.algorithm as RsaKeyAlgorithm).modulusLength >= 2048
    ? imported
    : null;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Single-client Google ID tokens only. Missing trust data and invalid proofs
// share the same failure result. Never forward claims or provider exceptions.
export async function verifyWorkspaceIdentity(
  idToken: string,
  login: WorkspaceLogin,
): Promise<Principal | null> {
  return (await verifyWorkspaceSession(idToken, login))?.principal ?? null;
}

export async function verifyWorkspaceSession(
  idToken: string,
  { audience, nonce, consumeNonce, keys, directory }: WorkspaceLogin,
): Promise<{ principal: Principal; subject: string; expires: number } | null> {
  try {
    if (
      typeof idToken !== "string" || idToken.length > 16 * 1024 ||
      typeof audience !== "string" || !audience.trim() ||
      typeof nonce !== "string" || !nonce.trim()
    ) return null;
    const parts = idToken.split(".");
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) {
      return null;
    }
    const [header, payload, signature] = parts;
    const key = await publicKey(header, keys);
    if (
      !key || !await crypto.subtle.verify(
        algorithm.name,
        key,
        decode(signature),
        new TextEncoder().encode(header + "." + payload),
      )
    ) return null;

    const c = object(payload);
    const now = Math.floor(Date.now() / 1000);
    if (
      c.nonce !== nonce || (c.azp !== undefined && c.azp !== audience) ||
      !timestamp(c.iat) || c.iat > now ||
      !timestamp(c.exp) || c.exp <= now ||
      (c.nbf !== undefined && (!timestamp(c.nbf) || c.nbf > now)) ||
      typeof c.iss !== "string" || typeof c.aud !== "string" ||
      typeof c.hd !== "string" || typeof c.email_verified !== "boolean" ||
      typeof c.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(c.sub)
    ) return null;
    const principal = google(
      {
        iss: c.iss,
        aud: c.aud,
        exp: c.exp,
        hd: c.hd,
        sub: c.sub,
        email_verified: c.email_verified,
      },
      audience,
      directory,
    );
    if (!principal || consumeNonce(nonce) !== true) return null;
    return {
      subject: c.sub,
      principal: {
        id: principal.id,
        grants: Object.freeze([...principal.grants]),
      },
      expires: c.exp,
    };
  } catch {
    return null;
  }
}
