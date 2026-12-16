import { smoke } from "./google_smoke.ts";
import { issuer } from "../testing/workspace.ts";
const origin = "https://steward.ex.invalid";
const fake = await issuer("local");
for (const hd of ["floorp.app", "outside.invalid"]) {
  Deno.test(
    "VPS login check isolates dashboard and consumes proof once: " + hd,
    async () => {
      let nonce = "";
      const sent: string[] = [];
      const endpoint = smoke({
        audience: "local",
        keys: () => [fake.key],
        directory: () => new Map(),
        exchange: () => {
          const iat = Math.floor(Date.now() / 1000);
          return fake.sign({
            iss: "https://accounts.google.com",
            sub: "test",
            hd,
            aud: "local",
            nonce,
            iat,
            exp: iat + 120,
            email_verified: true,
          });
        },
      }, (e) => sent.push(e));
      const landing = await endpoint(new Request(origin + "/auth/check"));
      if (landing.headers.get("Referrer-Policy") !== "origin") throw Error();
      const invalid = await endpoint(
        new Request(origin + "/auth/login", {
          method: "POST",
          headers: { origin: "null" },
        }),
      );
      if (invalid.status !== 403) throw Error();
      const start = await endpoint(
        new Request(origin + "/auth/login", {
          method: "POST",
          headers: { origin },
        }),
      );
      const params = new URL(start.headers.get("location")!).searchParams;
      nonce = params.get("nonce")!;
      const cookie = start.headers.getSetCookie()[0].split(";")[0];
      const done = () =>
        endpoint(
          new Request(
            origin + "/auth/callback?code=test&state=" + params.get("state"),
            { headers: { cookie } },
          ),
        );
      const res = await done();
      if (
        (await done()).status !== 403 ||
        (await endpoint(new Request(origin + "/api"))).status !== 404
      ) throw Error();
      if (hd !== "floorp.app") {
        if (
          res.status !== 403 || sent.includes("Google OIDC verified")
        ) throw Error();
        return;
      }
      if (
        res.status !== 303 || res.headers.get("location") !== "/auth/check" ||
        res.headers.getSetCookie().some((c) => c.includes("steward-session"))
      ) throw Error();
      const proof = res.headers.getSetCookie().find((c) =>
        c.startsWith("__Host-steward-proof=")
      )!.split(";")[0];
      const check = async () =>
        await (await endpoint(
          new Request(origin + "/auth/check", { headers: { cookie: proof } }),
        )).text();
      if (
        !(await check()).includes("ログインを確認しました") ||
        (await check()).includes("ログインを確認しました") ||
        !sent.includes("Google browser return verified")
      ) {
        throw Error();
      }
    },
  );
}
