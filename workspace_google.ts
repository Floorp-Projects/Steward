import type { WorkspaceProvider } from "./workspace_dashboard.ts";
import type { WorkspaceKey } from "./workspace_identity.ts";
import { providerJson as read, type Send } from "./provider_json.ts";
const endpoint = "https://oauth2.googleapis.com/token";
const jwks = "https://www.googleapis.com/oauth2/v3/certs";
export async function googleKeys(
  signal: AbortSignal,
  send: Send = fetch,
): Promise<WorkspaceKey[]> {
  const { keys } = await read(send, jwks, signal);
  if (
    !Array.isArray(keys) || !keys.length || keys.length > 32 ||
    keys.some((k) =>
      !k || k.alg !== "RS256" || k.use !== "sig" || k.kty !== "RSA" ||
      typeof k.kid !== "string" || !k.kid || typeof k.n !== "string" ||
      typeof k.e !== "string" || "d" in k
    ) || new Set(keys.map((k) => k.kid)).size !== keys.length
  ) throw Error("Invalid Google key set");
  return keys.map(({ kid, kty, use, alg, n, e }) => ({
    kid,
    kty,
    use,
    alg,
    n,
    e,
  }));
}

export function googleProvider(config: {
  audience: string;
  secret: string;
  origin: string;
  directory: WorkspaceProvider["directory"];
}, send: Send = fetch): WorkspaceProvider {
  const { audience, secret, origin, directory } = config;
  if (
    !/^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$/.test(audience) ||
    !secret || /\s/.test(secret) || !origin.startsWith("https://") ||
    new URL(origin).origin !== origin
  ) throw Error("Invalid Workspace configuration");
  const redirectUri = origin + "/auth/callback";
  return {
    audience,
    directory,
    keys: (signal) => googleKeys(signal, send),
    async exchange(input, signal) {
      if (
        input.audience !== audience || input.redirectUri !== redirectUri ||
        !input.code || input.code.length > 4096 ||
        !/^[\w-]{43}$/.test(input.verifier)
      ) throw Error("Login binding mismatch");
      const data = await read(
        send,
        endpoint,
        signal,
        new URLSearchParams({
          client_id: audience,
          client_secret: secret,
          code: input.code,
          code_verifier: input.verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        }),
      );
      if (
        typeof data.id_token !== "string" || !data.id_token ||
        data.id_token.length > 16384
      ) throw Error("Missing identity");
      return data.id_token;
    },
  };
}
