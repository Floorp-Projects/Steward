import { readWebhookBody } from "./webhook_body.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
function post(body: BodyInit, headers?: HeadersInit, signal?: AbortSignal) {
  return new Request("http://localhost/hooks/github", {
    method: "POST",
    body,
    headers,
    signal,
  });
}

Deno.test("分割された署名対象のバイト列を正規化せずに返し、読み取りを解放", async () => {
  const bytes = new TextEncoder().encode(' { "text": "例" }\r\n');
  const req = post(
    new ReadableStream({
      start(c) {
        for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    }),
    {
      "content-type": 'Application/JSON; charset="UTF-8"',
      "content-length": String(bytes.length),
      "content-encoding": "identity",
    },
  );
  const body = await readWebhookBody(req);
  if (typeof body === "number") throw Error("unexpected rejection");
  eq(body.toHex(), bytes.toHex());
  eq(req.body?.locked, false);
  eq(await readWebhookBody(req), 400);
  const raw = await readWebhookBody(post(new Uint8Array(2 ** 20)));
  if (typeof raw === "number") throw Error("unexpected rejection");
  eq(raw.byteLength, 2 ** 20);
});

Deno.test("大きすぎる長さや非対応形式は本文を読まずに中止", async () => {
  for (
    const [name, value, code] of [
      ["content-length", "1048577", 413],
      ["content-length", "1.5", 400],
      ["content-encoding", "gzip", 415],
      ["content-type", "text/plain", 415],
      ["content-type", "application/json; charset=utf-16", 415],
    ] as const
  ) {
    let reads = 0, cancelled = 0;
    const req = post(
      new ReadableStream({
        pull(c) {
          reads++;
          c.close();
        },
        cancel() {
          cancelled++;
        },
      }, { highWaterMark: 0 }),
      { [name]: value },
    );
    eq(await readWebhookBody(req), code);
    eq(reads, 0);
    eq(cancelled, 1);
    eq(req.body?.locked, false);
  }
});

Deno.test("読み込み中の上限超過・長さ不一致・空本文・ストリームエラーを処理", async () => {
  let cancelled = false;
  const large = post(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(2 ** 20));
        c.enqueue(Uint8Array.of(1));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  eq(await readWebhookBody(large), 413);
  eq(cancelled, true);
  eq(large.body?.locked, false);
  for (const length of ["1", "3"]) {
    eq(
      await readWebhookBody(
        post(Uint8Array.of(1, 2), { "content-length": length }),
      ),
      400,
    );
  }
  eq(await readWebhookBody(post(new Uint8Array())), 400);
  const broken = post(
    new ReadableStream({
      pull(c) {
        c.error(Error("disconnected"));
      },
    }),
  );
  eq(await readWebhookBody(broken), 400);
  eq(broken.body?.locked, false);
});

Deno.test("タイムアウト・開始前/読込中の中断でタイマーと読み取りを解放", {
  sanitizeOps: true,
  sanitizeResources: true,
}, async () => {
  for (const mode of ["timeout", "before", "during"]) {
    const stop = new AbortController();
    let cancelled = 0;
    const req = post(
      new ReadableStream({
        cancel() {
          cancelled++;
          return new Promise<void>(() => {});
        },
      }),
      undefined,
      stop.signal,
    );
    if (mode === "before") stop.abort();
    const result = readWebhookBody(req, mode === "timeout" ? 5 : 10000);
    if (mode === "during") stop.abort();
    eq(await result, 408);
    eq(cancelled, 1);
    eq(req.body?.locked, false);
  }
});
