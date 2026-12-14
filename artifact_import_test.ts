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
async function fixture(
  test: (
    f: {
      input: string;
      output: string;
      copy: { path: string; digest: string };
    },
  ) => Promise<void>,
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
    } finally {
      q.close();
    }
    const copy = { path, digest: snapshotDigest(path) };
    await test({ input, output, copy });
    check(snapshotDigest(path) === copy.digest);
    check([...Deno.readDirSync(output)].every((e) => e.name.endsWith(".zip")));
  } finally {
    for (const sub of [input, output]) {
      for (const id of [5, 6, 7]) {
        try {
          Deno.removeSync(sub + "/" + id + ".zip");
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) {
            console.error("fixture cleanup failed");
          }
        }
      }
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
    check([...Deno.readDirSync(output)].length === 1);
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
      check(![...Deno.readDirSync(output)].length);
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
    check([...Deno.readDirSync(output)].every((e) => e.name.endsWith(".part")));
    stop.abort();
    check(!await pending && cancelled);
    check(![...Deno.readDirSync(output)].length);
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
