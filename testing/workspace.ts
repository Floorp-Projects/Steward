// Ephemeral in-process issuer. Test data only. No file or network access.
function encode(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

export async function issuer(kid: string) {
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
