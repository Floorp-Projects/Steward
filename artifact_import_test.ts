import { collectMirror } from "./artifact_mirror.ts";
import { inspectCapacity } from "./artifact_capacity.ts";
import { Queue } from "./queue.ts";
import { collectArtifacts, incomingFiles } from "./artifact_import.ts";
import { snapshotDigest } from "./snapshot.ts";
import { createHash } from "node:crypto";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected intake result");
}
const signal = new AbortController().signal;
const target = { repository: 1, run: 8, attempt: 2, maxBytes: 70003 };
const first = new Uint8Array(70000).fill(65);
const second = Uint8Array.of(1, 2, 3);
function info(data: Uint8Array) {
  return {
    digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
    size: data.length,
  };
}
function staged(output: string) {
  const entries = [...Deno.readDirSync(output)];
  check(entries.some((e) => e.name === ".steward-import.lock" && e.isFile));
  return entries.filter((e) => e.name !== ".steward-import.lock");
}
function remove(path: string) {
  try {
    Deno.removeSync(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
async function fixture(
  test: (
    f: {
      input: string;
      output: string;
      copy: { path: string; digest: string };
    },
  ) => Promise<void>,
  ambiguous = false,
) {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const path = dir + "/queue.sqlite",
    input = dir + "/input",
    output = dir + "/output";
  Deno.mkdirSync(input);
  Deno.mkdirSync(output);
  try {
    const q = new Queue(path);
    try {
      check(
        q.bindArtifactOrigins(
          {
            repositoryId: 1,
            headRepositoryId: 2,
            workflowId: 3,
            sha: "a".repeat(40),
          },
          { runId: 8, attempt: 2 },
          new Map([[5, info(first)], [6, info(second)]]),
        ),
      );
      if (ambiguous) {
        check(
          q.bindArtifactOrigins(
            {
              repositoryId: 2,
              headRepositoryId: 2,
              workflowId: 3,
              sha: "a".repeat(40),
            },
            { runId: 8, attempt: 2 },
            new Map([[6, info(second)]]),
          ),
        );
      }
    } finally {
      q.close();
    }
    const copy = { path, digest: snapshotDigest(path) };
    await test({ input, output, copy });
    check(snapshotDigest(path) === copy.digest);
    if (ambiguous) check([...Deno.readDirSync(output)].length === 0);
    else check(staged(output).every((e) => e.name.endsWith(".zip")));
  } finally {
    for (const sub of [input, output]) {
      for (const id of [5, 6, 7]) remove(sub + "/" + id + ".zip");
      remove(sub + "/.steward-import.lock");
      remove(sub + "/.steward-import.part");
      Deno.removeSync(sub);
    }
    Deno.removeSync(path);
    Deno.removeSync(dir);
  }
}

Deno.test("原本を台帳から選択し、一部欠落・再起動・既存ファイル衝突時にも上書きしない", () =>
  fixture(async ({ input, output, copy }) => {
    const read = incomingFiles(input);
    const collect = () => collectArtifacts(copy, target, output, read, signal);
    Deno.writeFileSync(input + "/6.zip", second);
    Deno.writeFileSync(input + "/7.zip", second);
    const partial = await collect();
    check(
      partial?.stored === 1 && partial.unavailable === 1 &&
        !partial.releaseAllowed,
    );
    check(staged(output).length === 1);
    Deno.removeSync(input + "/6.zip");
    Deno.writeFileSync(input + "/5.zip", first);
    const retry = await collect();
    check(retry?.stored === 1 && retry.existing === 1);
    check(
      info(Deno.readFileSync(output + "/5.zip")).digest === info(first).digest,
    );
    Deno.writeTextFileSync(output + "/6.zip", "bad");
    Deno.writeFileSync(input + "/6.zip", second);
    const conflict = await collect();
    check(conflict?.conflict === 1 && conflict.existing === 1);
    check(Deno.readTextFileSync(output + "/6.zip") === "bad");
  }));

Deno.test("台帳と試行、合計容量を先に照合し、短い原本・超過・同サイズの内容違いを公開しない", () =>
  fixture(async ({ input, output, copy }) => {
    let calls = 0;
    const read = () => {
      calls++;
      return Promise.resolve(null);
    };
    for (
      const patch of [{ repository: 2 }, { run: 9 }, { attempt: 1 }, {
        maxBytes: 70002,
      }]
    ) {
      check(
        !await collectArtifacts(
          copy,
          { ...target, ...patch },
          output,
          read,
          signal,
        ),
      );
    }
    check(
      !await collectArtifacts(
        { ...copy, digest: info(first).digest },
        target,
        output,
        read,
        signal,
      ),
    );
    check(calls === 0);
    for (
      const bytes of [
        new Uint8Array(0),
        new Uint8Array(2),
        new Uint8Array(4),
        new Uint8Array(3),
      ]
    ) {
      Deno.writeFileSync(input + "/6.zip", bytes);
      const r = await collectArtifacts(
        copy,
        target,
        output,
        incomingFiles(input),
        signal,
      );
      check(r?.unavailable === 2 && r.stored === 0);
      check(!staged(output).length);
    }
  }));

Deno.test("本文待ちの中断で仮ファイルを閉じ、同じ試行で再取得できる", () =>
  fixture(async ({ input, output, copy }) => {
    const stop = new AbortController(), waiting = Promise.withResolvers<void>();
    let cancelled = false;
    const pending = collectArtifacts(
      copy,
      target,
      output,
      () =>
        Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(first.subarray(0, 10));
            },
            pull() {
              waiting.resolve();
            },
            cancel() {
              cancelled = true;
            },
          }, { highWaterMark: 0 }),
        ),
      stop.signal,
    );
    await waiting.promise;
    check(staged(output).every((e) => e.name.endsWith(".part")));
    stop.abort();
    check(!await pending && cancelled);
    check(!staged(output).length);
    Deno.writeFileSync(input + "/5.zip", first);
    Deno.writeFileSync(input + "/6.zip", second);
    check(
      (await collectArtifacts(
        copy,
        target,
        output,
        incomingFiles(input),
        signal,
      ))?.stored === 2,
    );
  }));

Deno.test("初回応答待ちの排他を中断で解放し、遅れて届いた本文は破棄する", () =>
  fixture(async ({ input, output, copy }) => {
    const stop = new AbortController(),
      started = Promise.withResolvers<void>(),
      late = Promise.withResolvers<ReadableStream<Uint8Array>>();
    const pending = collectArtifacts(copy, target, output, () => {
      started.resolve();
      return late.promise;
    }, stop.signal);
    await started.promise;
    check(staged(output).some((e) => e.name.endsWith(".part")));
    check(
      !await collectArtifacts(
        copy,
        target,
        output,
        incomingFiles(input),
        signal,
      ),
    );
    check(staged(output).some((e) => e.name.endsWith(".part")));
    stop.abort();
    check(!await pending);
    check(!staged(output).length);
    let cancelled = false;
    late.resolve(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    );
    await Promise.resolve();
    check(cancelled);
    Deno.writeFileSync(input + "/5.zip", first);
    check(
      (await collectArtifacts(
        copy,
        target,
        output,
        incomingFiles(input),
        signal,
      ))?.stored === 1,
    );
  }));

Deno.test("確定直後の停止で仮名が原本へのリンクでも、再開時に確定済み内容を変更しない", () =>
  fixture(async ({ input, output, copy }) => {
    const final = output + "/5.zip";
    Deno.writeFileSync(final, first);
    Deno.linkSync(final, output + "/.steward-import.part");
    Deno.writeFileSync(input + "/6.zip", second);
    const result = await collectArtifacts(
      copy,
      target,
      output,
      incomingFiles(input),
      signal,
    );
    check(result?.existing === 1 && result.stored === 1);
    check(info(Deno.readFileSync(final)).digest === info(first).digest);
  }));

Deno.test("並行取得時に先行する確定原本を保持し、競合内容が異なる場合も置換しない", () =>
  fixture(async ({ input, output, copy }) => {
    Deno.writeFileSync(input + "/5.zip", first);
    Deno.writeFileSync(input + "/6.zip", second);
    const read = incomingFiles(input);
    const r = await collectArtifacts(copy, target, output, (id, s) => {
      Deno.writeFileSync(
        output + "/" + id + ".zip",
        id === 5 ? first : Uint8Array.of(3, 2, 1),
        { createNew: true },
      );
      return read(id, s);
    }, signal);
    check(r?.existing === 1 && r.conflict === 1 && r.stored === 0);
    check(Deno.readFileSync(output + "/6.zip")[0] === 3);
  }));
const enough = () => 1000000n;
Deno.test("他の試行も含めて容量上限を適用し、既存分は再取得せず、増枠後は保留分だけ取り込む", () =>
  fixture(async ({ input, output, copy }) => {
    Deno.writeFileSync(input + "/5.zip", first);
    Deno.writeFileSync(input + "/6.zip", second);
    Deno.writeFileSync(output + "/5.zip", first);
    Deno.writeFileSync(output + "/7.zip", second);
    const provider = incomingFiles(input);
    const calls: number[] = [];
    const collect = (maxStoredBytes: number, minFreeBytes = 1) =>
      collectArtifacts(
        copy,
        { ...target, capacity: { maxStoredBytes, minFreeBytes } },
        output,
        (id, s) => {
          calls.push(id);
          return provider(id, s);
        },
        signal,
        enough,
      );
    const r = await collect(70005);
    check(
      r?.existing === 1 && r.capacityHeld === 1 && r.unavailable === 1 &&
        !calls.length,
    );
    const low = await collect(70006, Number.MAX_SAFE_INTEGER);
    check(low?.capacityHeld === 1 && !calls.length);
    const ok = await collect(70006);
    check(
      ok?.stored === 1 && ok.existing === 1 && ok.capacityHeld === 0 &&
        calls.join() === "6",
    );
    const status = inspectCapacity(output, {
      maxStoredBytes: 70006,
      minFreeBytes: 1,
    }, enough);
    check(
      status?.storedBytes === 70006 && status.files === 3 &&
        status.remainingBytes === 0,
    );
    check(!await collect(-1) && !await collect(70006, -1));
    check((await collect(70006))?.existing === 2 && calls.join() === "6");
  }));
Deno.test("取り込み中に保管先の残量が変わったら正式名で公開せず、再試行できる", () =>
  fixture(async ({ input, output, copy }) => {
    Deno.writeFileSync(input + "/5.zip", first);
    Deno.writeFileSync(input + "/6.zip", second);
    const policy = { maxStoredBytes: 70003, minFreeBytes: 1 };
    const read = incomingFiles(input);
    const result = await collectArtifacts(
      copy,
      { ...target, capacity: policy },
      output,
      (id, s) => {
        if (id === 5) {
          Deno.writeFileSync(output + "/7.zip", new Uint8Array(70000));
        }
        return read(id, s);
      },
      signal,
      enough,
    );
    check(result?.capacityHeld === 1 && result.stored === 1);
    check(
      staged(output).map((e) => e.name).sort().join() === "6.zip,7.zip",
    );
    remove(output + "/7.zip");
    const retry = await collectArtifacts(
      copy,
      { ...target, capacity: policy },
      output,
      read,
      signal,
      enough,
    );
    check(retry?.existing === 1 && retry.stored === 1);
  }));
Deno.test("残量取得不能と取得途中の空き不足で保留し、正式名も一時ファイルも残さない", () =>
  fixture(async ({ input, output, copy }) => {
    Deno.writeFileSync(input + "/5.zip", first);
    Deno.writeFileSync(input + "/6.zip", second);
    const capacity = { maxStoredBytes: 70003, minFreeBytes: 100 };
    let reads = 0;
    const fetch = incomingFiles(input);
    const run = (space: () => bigint) =>
      collectArtifacts(
        copy,
        { ...target, capacity },
        output,
        (id, s) => {
          reads++;
          return fetch(id, s);
        },
        signal,
        space,
      );
    for (
      const bad of [() => -1n, () => {
        throw Error("measurement unavailable");
      }, () => 102n]
    ) {
      check((await run(bad))?.capacityHeld === 2 && reads === 0);
    }
    let n = 0;
    const held = await run(() => ++n === 1 ? 70100n : 99n);
    check(
      held?.capacityHeld === 2 && Number(reads) === 1 &&
        staged(output).length === 0,
    );
    check((await run(enough))?.stored === 2);
  }));
Deno.test("原本の転送中に空きが減れば残りを読み続けず、仮ファイルを閉じて保留", () =>
  fixture(async ({ copy, output }) => {
    let chunks = 0, cancelled = false;
    const capacity = { maxStoredBytes: 70003, minFreeBytes: 100 };
    const result = await collectArtifacts(
      copy,
      { ...target, capacity },
      output,
      () =>
        Promise.resolve(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              chunks++;
              controller.enqueue(new Uint8Array(16384));
            },
            cancel() {
              cancelled = true;
            },
          }, { highWaterMark: 0 }),
        ),
      signal,
      () => chunks >= 1 ? 100n : 70100n,
    );
    check(
      result?.capacityHeld === 2 && cancelled && chunks === 1 &&
        staged(output).length === 0,
    );
  }));
Deno.test("単一チャンクでも64KiB経過後と正式名の確定前に残量を再確認", () =>
  fixture(async ({ copy, output }) => {
    const capacity = { maxStoredBytes: 70003, minFreeBytes: 100 };
    for (const stopAt of [3, 4]) {
      let checks = 0;
      const observed: number[] = [];
      const result = await collectArtifacts(
        copy,
        { ...target, capacity },
        output,
        () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(first);
                c.close();
              },
            }),
          ),
        signal,
        () => {
          checks++;
          if (checks > 1 && checks <= stopAt) {
            observed.push(Deno.statSync(output + "/.steward-import.part").size);
          }
          return checks < stopAt ? 70100n : 99n;
        },
      );
      check(
        result?.capacityHeld === 2 && result.stored === 0 &&
          staged(output).length === 0,
      );
      check(observed.join() === (stopAt === 3 ? "0,65536" : "0,65536,70000"));
    }
  }));
const mirror = "https://qa.example.invalid";
const options = {
  ...target,
  capacity: { maxStoredBytes: 70003, minFreeBytes: 100 },
  timeoutMs: 3000,
};
const free = () => 70103n;
const zip = { "content-type": "application/zip" };
Deno.test("独立保管元の試行別取得は未保存分に限定し、同じ長さの別内容を再取得する", () =>
  fixture(async ({ copy, output }) => {
    const calls: string[] = [];
    let retry = false;
    const collect = () =>
      collectMirror(copy, options, output, mirror, signal, (req) => {
        calls.push(req.url);
        check(
          req.method === "GET" && req.redirect === "error" &&
            req.credentials === "omit" && req.cache === "no-store" &&
            req.headers.get("accept-encoding") === "identity",
        );
        const bytes = req.url.endsWith("/5.zip")
          ? first
          : retry
          ? second
          : Uint8Array.of(3, 2, 1);
        return Promise.resolve(
          new Response(bytes, {
            headers: { ...zip, "content-length": String(bytes.length) },
          }),
        );
      }, free);
    const partial = await collect();
    check(
      partial?.stored === 1 && partial.unavailable === 1 &&
        !partial.releaseAllowed,
    );
    retry = true;
    const done = await collect();
    check(
      done?.existing === 1 && done.stored === 1 && done.unavailable === 0 &&
        !done.releaseAllowed,
    );
    check(
      calls.join() ===
        [5, 6, 6].map((id) => mirror + "/artifacts/1/8/2/" + id + ".zip")
          .join(),
    );
  }));
Deno.test("取得元や上限の不備では通信せず、転送・範囲応答・変換・長さ違いは本文を破棄", () =>
  fixture(async ({ copy, output }) => {
    let calls = 0, cancelled = 0;
    let init: ResponseInit = {};
    const request = () => {
      calls++;
      return Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancelled++;
            },
          }, { highWaterMark: 0 }),
          init,
        ),
      );
    };
    for (
      const origin of [
        "http://qa.example.invalid",
        mirror + "/other",
        mirror + "?x",
        mirror + "#x",
        "invalid",
      ]
    ) {
      check(
        !await collectMirror(
          copy,
          options,
          output,
          origin,
          signal,
          request,
          free,
        ),
      );
    }
    for (const timeoutMs of [0, 1.5, NaN, 2147483648]) {
      check(
        !await collectMirror(
          copy,
          { ...options, timeoutMs },
          output,
          mirror,
          signal,
          request,
          free,
        ),
      );
    }
    check(calls === 0);
    for (
      init of [
        { status: 302, headers: { ...zip, location: mirror } },
        { status: 206, headers: zip },
        { headers: { ...zip, "content-range": "bytes 0-2/3" } },
        { headers: { ...zip, "content-encoding": "gzip" } },
        { headers: { ...zip, "content-length": "4" } },
        { headers: { "content-type": "text/html" } },
      ]
    ) {
      const r = await collectMirror(
        copy,
        options,
        output,
        mirror,
        signal,
        request,
        free,
      );
      check(r?.unavailable === 2 && !r.stored && staged(output).length === 0);
    }
    check(Number(calls) === 12 && cancelled === 12);
  }));
Deno.test("応答前と本文途中の停止を原本ごとに打ち切り、遅着した本文も破棄し排他を解放", () =>
  fixture(async ({ copy, output }) => {
    const late = Promise.withResolvers<Response>();
    let cancelled = 0;
    const body = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.of(1));
          },
          cancel() {
            cancelled++;
          },
        }),
        { headers: zip },
      );
    const stops: AbortSignal[] = [];
    const r = await collectMirror(
      copy,
      { ...options, timeoutMs: 150 },
      output,
      mirror,
      signal,
      (req) => {
        stops.push(req.signal);
        return stops.length === 1 ? late.promise : Promise.resolve(body());
      },
      free,
    );
    check(
      r?.unavailable === 2 && staged(output).length === 0 &&
        stops.length === 2 && stops.every((s) => s.aborted),
    );
    late.resolve(body());
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(cancelled === 2);
    const retry = await collectMirror(
      copy,
      options,
      output,
      mirror,
      signal,
      (req) =>
        Promise.resolve(
          new Response(req.url.endsWith("5.zip") ? first : second, {
            headers: zip,
          }),
        ),
      free,
    );
    check(retry?.stored === 2);
  }));
Deno.test("確定前の同期測定で期限が過ぎた原本は公開せず、次の原本は個別期限で取得", () =>
  fixture(async ({ copy, output }) => {
    let delayed = false;
    const result = await collectMirror(
      copy,
      { ...options, timeoutMs: 250 },
      output,
      mirror,
      signal,
      (req) =>
        Promise.resolve(
          new Response(req.url.endsWith("5.zip") ? first : second, {
            headers: zip,
          }),
        ),
      () => {
        const part = output + "/.steward-import.part";
        if (
          !delayed && staged(output).some((e) => e.name.endsWith(".part")) &&
          Deno.statSync(part).size === first.length
        ) {
          delayed = true;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
        return free();
      },
    );
    check(
      delayed && result?.stored === 1 && result.unavailable === 1 &&
        staged(output).map((e) => e.name).join() === "6.zip",
    );
  }));
Deno.test("別リポジトリの同一原本IDは内容が同じでも取得と保存を全件保留", () =>
  fixture(async ({ copy, output }) => {
    let calls = 0;
    const result = await collectMirror(
      copy,
      options,
      output,
      mirror,
      signal,
      () => {
        calls++;
        return Promise.resolve(new Response(second, { headers: zip }));
      },
      free,
    );
    check(result === null && calls === 0);
  }, true));
