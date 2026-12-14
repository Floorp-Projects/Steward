import { intakeListener } from "./intake_listener.ts";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected intake lifecycle");
}
const post = (body: BodyInit = "synthetic") =>
  new Request("http://localhost/hooks/github", { method: "POST", body });
const ready = () => new Request("http://localhost/readyz");

Deno.test("受付上限・終了待ちの間は新規受信を保留し、最後の処理まで待つ", async () => {
  const pending = [
    Promise.withResolvers<Response>(),
    Promise.withResolvers<Response>(),
  ];
  let calls = 0, cancelled = 0;
  const listener = intakeListener(
    (req) =>
      req.method === "GET"
        ? Promise.resolve(new Response(null, { status: 204 }))
        : pending[calls++].promise,
    2,
  );
  const first = listener.handle(post()), second = listener.handle(post());
  check(listener.active === 2);
  const excess = post(
    new ReadableStream({
      cancel() {
        cancelled++;
        return new Promise(() => {});
      },
    }),
  );
  check((await listener.handle(excess)).status === 503 && cancelled === 1);
  check((await listener.handle(ready())).status === 503);
  const stopping = listener.drain();
  check(stopping === listener.drain());
  let done = false;
  stopping.then(() => done = true);
  pending[1].resolve(new Response(null, { status: 202 }));
  check((await second).status === 202 && !done);
  check((await listener.handle(post())).status === 503 && calls === 2);
  check((await listener.handle(ready())).status === 503);
  check(
    (await listener.handle(new Request("http://localhost/healthz"))).status ===
      204,
  );
  pending[0].resolve(new Response(null, { status: 204 }));
  check((await first).status === 204);
  await stopping;
  check(done && Number(listener.active) === 0);
  check((await listener.handle(post())).status === 503);
});

Deno.test("受付処理が例外で終わった場合も枠を解放し再受付する", async () => {
  let calls = 0;
  const listener = intakeListener(async () => {
    if (++calls === 1) throw Error("unavailable");
    return await Promise.resolve(new Response(null, { status: 202 }));
  }, 1);
  check(await listener.handle(post()).catch(() => null) === null);
  check(listener.active === 0);
  check((await listener.handle(post())).status === 202);
  await listener.drain();
});
