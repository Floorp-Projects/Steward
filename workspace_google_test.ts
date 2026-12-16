import { googleKeys, googleProvider } from "./workspace_google.ts";
const config = {
  audience: "123-abc.apps.googleusercontent.com",
  secret: "dummy",
  origin: "https://steward.example",
  directory: () => new Map(),
};
const input = {
  audience: config.audience,
  redirectUri: config.origin + "/auth/callback",
  code: "fake+code",
  verifier: "a".repeat(43),
};
const signal = new AbortController().signal;
async function reject(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    if (!String(error).includes("dummy")) return;
  }
  throw Error("Expected sanitized failure");
}
Deno.test("Google exchange binds the callback and verifier and returns only identity", async () => {
  let calls = 0;
  const provider = googleProvider(config, async (request) => {
    calls++;
    const form = new URLSearchParams(await request.text());
    if (
      request.url !== "https://oauth2.googleapis.com/token" ||
      request.method !== "POST" || request.redirect !== "error" ||
      request.credentials !== "omit" ||
      form.get("client_secret") !== config.secret ||
      form.get("code") !== input.code ||
      form.get("code_verifier") !== input.verifier
    ) throw Error();
    return Response.json({ id_token: "signed", access_token: "unused" });
  });
  for (
    const change of [{ audience: "other" }, {
      redirectUri: "https://example.net",
    }, { verifier: "short" }]
  ) {
    await reject(() => provider.exchange({ ...input, ...change }, signal));
  }
  if (await provider.exchange(input, signal) !== "signed" || calls !== 1) {
    throw Error();
  }
});
Deno.test("Google failures, duplicate fields and malformed signing keys stop login", async () => {
  for (
    const send of [
      () => Promise.reject(Error("dummy")),
      () => Promise.resolve(new Response(null, { status: 302 })),
      () =>
        Promise.resolve(
          new Response('{"id_token":"a","id_token":"b"}', {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      () => Promise.resolve(Response.json({ access_token: "dummy" })),
    ]
  ) {
    await reject(() => googleProvider(config, send).exchange(input, signal));
  }
  const key = {
    kid: "1",
    kty: "RSA",
    alg: "RS256",
    use: "sig",
    n: "n",
    e: "AQAB",
  };
  for (const keys of [[], [key, key], [{ ...key, d: "dummy" }]]) {
    await reject(() =>
      googleKeys(signal, () => Promise.resolve(Response.json({ keys })))
    );
  }
  if (
    (await googleKeys(
      signal,
      () => Promise.resolve(Response.json({ keys: [key] })),
    )).length !== 1
  ) throw Error();
});
