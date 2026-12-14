import {
  verifyWorkspaceIdentity,
  type WorkspaceKey,
  type WorkspaceLogin,
} from "./workspace_identity.ts";

// Never interpolate a proof, key, principal, or raw exception in a test error.
function check(value: unknown): asserts value {
  if (!value) throw Error("Workspace identity assertion failed");
}

function encode(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

async function issuer(kid: string) {
  const algorithm = {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256",
    publicExponent: new Uint8Array([1, 0, 1]),
    modulusLength: 2048,
  };
  const pair = await crypto.subtle.generateKey(algorithm, false, [
    "sign",
    "verify",
  ]);
  const key = {
    ...await crypto.subtle.exportKey("jwk", pair.publicKey),
    kid,
    use: "sig",
  };
  return {
    key,
    async sign(claims: unknown, fields: Record<string, unknown> = {}) {
      const header = { alg: "RS256", typ: "JWT", kid, ...fields };
      const input = encode(header) + "." + encode(claims);
      const bytes = await crypto.subtle.sign(
        algorithm.name,
        pair.privateKey,
        new TextEncoder().encode(input),
      );
      return input + "." + new Uint8Array(bytes).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      });
    },
  };
}

function login(keys: WorkspaceKey[]) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://accounts.google.com",
    sub: "synthetic-subject",
    aud: "test-client",
    azp: "test-client",
    hd: "floorp.app",
    email_verified: true,
    nonce: crypto.randomUUID(),
    iat: now - 60,
    nbf: now - 30,
    exp: now + 600,
  };
  const outstanding = new Set<string>([claims.nonce]);
  const directory = new Map([[claims.sub, ["view", "pause"] as const]]);
  const request: WorkspaceLogin = {
    audience: claims.aud,
    nonce: claims.nonce,
    consumeNonce: (nonce) => outstanding.delete(nonce),
    keys: () => keys,
    directory,
  };
  return { claims, request, outstanding, directory };
}

Deno.test("Workspace の署名付き本人情報を検証し、操作権限は現在の台帳だけから取得", async () => {
  const provider = await issuer("first");
  const { request, claims, outstanding } = login([provider.key]);
  const proof = await provider.sign({ ...claims, grants: ["emergency"] });
  const principal = await verifyWorkspaceIdentity(proof, request);
  check(principal?.id === "google/" + claims.sub);
  check(principal.grants.join(",") === "view,pause");
  check(Object.keys(principal).length === 2);
  check(!outstanding.size);
  check(await verifyWorkspaceIdentity(proof, request) === null);

  const next = login([provider.key]);
  const signed = await provider.sign(next.claims);
  next.directory.clear();
  const member = await verifyWorkspaceIdentity(signed, next.request);
  check(member?.id === principal.id && member.grants.length === 0);
});

Deno.test("Workspace の発行元、対象、利用者、所属、確認状態、時刻と nonce の不足・不一致を拒否", async () => {
  const provider = await issuer("claims");
  const { request, claims, outstanding } = login([provider.key]);
  for (
    const fields of [
      { iss: "https://example.invalid" },
      { aud: "other" },
      { aud: [claims.aud, "other"] },
      { azp: "other" },
      { hd: "example.invalid" },
      { hd: undefined },
      { email_verified: false },
      { email_verified: "true" },
      { sub: "" },
      { sub: "   " },
      { sub: 1 },
      { sub: "a".repeat(256) },
      { nonce: undefined },
      { nonce: "different" },
      { iat: undefined },
      { iat: claims.exp - 60 },
      { iat: claims.iat + 0.5 },
      { exp: claims.iat },
      { exp: String(claims.exp) },
      { exp: undefined },
      { nbf: claims.exp - 60 },
      { nbf: null },
    ]
  ) {
    const proof = await provider.sign({ ...claims, ...fields });
    check(await verifyWorkspaceIdentity(proof, request) === null);
  }
  check(outstanding.size === 1);
  const proof = await provider.sign({
    ...claims,
    azp: undefined,
    nbf: undefined,
  });
  check(await verifyWorkspaceIdentity(proof, request));
});

Deno.test("Workspace は現在の署名鍵だけを使用し、切替前後と取得不能、曖昧な鍵を区別", async () => {
  const previous = await issuer("old"), current = await issuer("new");
  const { request, claims, outstanding } = login([previous.key]);
  const proof = await current.sign(claims);
  const old = await previous.sign(claims);
  let active: WorkspaceKey[] = [previous.key];
  request.keys = () => Promise.resolve(active);
  check(await verifyWorkspaceIdentity(proof, request) === null);
  for (
    active of [
      [{ ...previous.key, kid: current.key.kid }],
      [current.key, current.key],
      [{ ...current.key, alg: "RS512" }],
      [{ ...current.key, use: "enc" }],
      [],
    ]
  ) check(await verifyWorkspaceIdentity(proof, request) === null);
  check(
    await verifyWorkspaceIdentity(proof, {
      ...request,
      keys: () => {
        throw Error("Provider unavailable");
      },
    }) === null,
  );
  active = [current.key];
  check(await verifyWorkspaceIdentity(old, request) === null);
  check(outstanding.size === 1);
  check(await verifyWorkspaceIdentity(proof, request));
});

Deno.test("Workspace は未対応の形式やヘッダーでは鍵を問い合わせず、認証を確定しない", async () => {
  const provider = await issuer("format");
  const { request, claims, outstanding } = login([provider.key]);
  let calls = 0;
  request.keys = () => {
    calls++;
    return [provider.key];
  };
  for (
    const proof of [
      "",
      "a.b.c",
      "1".repeat(16 * 1024 + 1),
      await provider.sign(claims, { alg: "RS512" }),
      await provider.sign(claims, { kid: "" }),
      await provider.sign(claims, { typ: "other" }),
      await provider.sign(claims, { crit: ["extended"] }),
    ]
  ) check(await verifyWorkspaceIdentity(proof, request) === null);
  check(calls === 0 && outstanding.size === 1);
});

Deno.test("Workspace のログイン期限切れ、保存先障害と同時確定では一度だけ成功", async () => {
  const provider = await issuer("nonce");
  const { request, claims, outstanding } = login([provider.key]);
  const proof = await provider.sign(claims);
  for (
    const fields of [
      { nonce: "" },
      { audience: "" },
      { consumeNonce: () => false },
      {
        consumeNonce: () => {
          throw Error("Storage unavailable");
        },
      },
    ]
  ) {
    check(
      await verifyWorkspaceIdentity(proof, { ...request, ...fields }) === null,
    );
  }
  const results = await Promise.all([
    verifyWorkspaceIdentity(proof, request),
    verifyWorkspaceIdentity(proof, request),
  ]);
  check(results.filter(Boolean).length === 1 && outstanding.size === 0);
});
